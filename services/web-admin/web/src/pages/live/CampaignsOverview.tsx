import { displayZone, partsOf } from "@/lib/zone";
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, BadgeCheck, Bot, Database, Megaphone, PhoneCall, PhoneOutgoing, Rocket, ShieldCheck, Upload, Users, WandSparkles } from "lucide-react";
import { api, ApiError, errorText } from "@/lib/api";
import { csvToRecords, parseCsv } from "@/lib/csv";
import { cn } from "@/lib/cn";
import { useRegistryAgents } from "@/lib/aiAgentRegistry";
import { useServiceAvailable } from "@/lib/svc";
import { svc } from "./CampaignPilot";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { EmptyState, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { Funnel, KpiTile, SegmentedControl, StackedBars, StatusPill, seriesColor, type PillTone } from "@/components/ds";

/**
 * Outbound campaigns overview (build plan P4-13, the deck's campaigns screen): five tiles, every campaign with
 * mode, status, progress, connect rate and source, the selected campaign's funnel, calls per hour with the
 * pacing, and the three-step launch (audience, who calls, schedule). Numbers come from the dialer's
 * GET campaigns/overview (services/dialer/internal/server/overview.go).
 */

// ---- dialer shapes (GET .../campaigns/overview) ----
interface Funnel_ { numbers_called: number; dials: number; live: number; right_party: number; converted: number; ai_connected: number; ai_contained: number; abandoned: number }
interface Figures {
  records: number; called: number; retries_left: number; dials: number; live: number; dnc_blocked: number;
  today: Funnel_; hourly: Array<{ hour: number; dials: number; connected: number }>; lists: number; last_list_name: string; last_source: string;
}
export interface OverviewCampaign {
  id: string; name: string; description?: string; mode: string; status: "draft" | "running" | "paused" | "completed" | "archived";
  ai_agent_id?: string; ai?: { max_concurrent?: number; language?: string }; queue_number?: string; start_at?: string; default_country?: string;
  best_time?: { enabled: boolean }; results_to_crm?: boolean; max_attempts?: number;
  figures: Figures | null; connect_rate_pct: number | null; source_label: string; scheduled: boolean;
  calling_window: { start: string; end: string; zone: string } | null; lines: number;
  live: { abandon?: { rate_pct?: number; limit_pct?: number } } | null;
}
interface Tiles {
  calls_placed_today: number; running_campaigns: number; connect_rate_pct: number | null; best_time_lift_pts: number | null;
  conversions_today: number; conversion_pct: number | null; ai_handled_pct: number | null; ai_connected_today: number;
  abandon_rate_pct: number | null; abandon_limit_pct: number | null; live_answers_today: number; dnc_checked_pct: number | null;
}
interface Overview { tiles: Tiles; campaigns: OverviewCampaign[] | null; time_zone: string }
interface AcdQueue { id: string; name: string; display_name: string; number: string | null; channels?: string[];enabled?:boolean }

const MODES: Record<string, { label: string; tone: PillTone }> = {
  ai_agent: { label: "AI agent", tone: "ai" }, predictive: { label: "Predictive", tone: "info" }, progressive: { label: "Progressive", tone: "info" },
  power: { label: "Power", tone: "info" }, preview: { label: "Preview", tone: "info" },
};
const title = (name: string) => { const t = name.replace(/_/g, " "); return t.charAt(0).toUpperCase() + t.slice(1); };
const slug = (v: string) => v.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^[^a-z]+/, "").replace(/_{2,}/g, "_").slice(0, 40);
const pct = (v: number | null | undefined, digits = 0) => (v == null ? "–" : `${v.toFixed(digits)}%`);
const hhmm = (iso: string) => new Date(iso).toLocaleTimeString([], { timeZone: displayZone(), hour: "2-digit", minute: "2-digit", hour12: false });
const zone = displayZone;

function statusOf(c: OverviewCampaign): { label: string; tone: PillTone; dot?: boolean } {
  if (c.scheduled && c.start_at) return { label: `Scheduled ${new Date(c.start_at).toLocaleDateString(undefined, { timeZone: displayZone() })} ${hhmm(c.start_at)}`, tone: "neutral" };
  switch (c.status) {
    case "running": return { label: "Running", tone: "success", dot: true };
    case "paused": return { label: "Paused", tone: "warning" };
    case "draft": return { label: "Draft", tone: "neutral" };
    case "completed": return { label: "Completed", tone: "info" };
    default: return { label: "Archived", tone: "neutral" };
  }
}

type View = "all" | "active" | "draft" | "scheduled" | "finished";
const inView = (c: OverviewCampaign, v: View) =>
  v === "all" ? true : v === "draft" ? c.status === "draft" : v === "finished" ? c.status === "completed" || c.status === "archived"
    : v === "scheduled" ? c.scheduled
      : (c.status === "running" || c.status === "paused") && !c.scheduled;

export function useOverview(tid: string) {
  return useQuery({
    queryKey: ["dialer", tid, "overview"],
    queryFn: () => svc<Overview>("dialer", `tenants/${tid}/campaigns/overview?tz=${encodeURIComponent(zone())}`),
    refetchInterval: 10_000,
  });
}

/** A campaign started from elsewhere, e.g. the next step of an "Ask your contact center" answer. */
/** A topic's customers in a period (conv-intel insights/topics/{key}/audience); expected is the count the answer showed. */
export interface TopicAudienceRef { topic: string; from: string; to: string; expected?: number }
export interface CampaignPrefill { name?: string; source?: string; brief?: string; audience?: TopicAudienceRef }
interface TopicAudience {
  key: string; label: string; customers: number; truncated: boolean;
  items: Array<{ customer_id: string; name: string | null; language: string | null; phone: string; conversations: number; last_contact_at: string }>;
}

export function CampaignsOverview({ tid, isAdmin, onOpen, wizardRef, prefill }: { tid: string; isAdmin: boolean; onOpen: (id: string) => void; wizardRef: React.RefObject<HTMLDivElement | null>; prefill?: CampaignPrefill }) {
  const q = useOverview(tid);
  const [pickedView, setView] = useState<View|null>(null);
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const agents = useRegistryAgents(tid);

  const agentName = (id?: string) => agents.data?.items.find((a) => a.agent_id === id)?.name ?? id;
  if (q.isLoading) return <div className="space-y-4"><Skeleton className="h-28" /><Skeleton className="h-96" /></div>;
  if (q.error || !q.data) return <Card><EmptyState icon={<AlertTriangle />} title="Campaigns could not be loaded" description={errorText(q.error)} /></Card>;
  const t = q.data.tiles;
  const all = q.data.campaigns ?? [];
  const view=pickedView??(all.some(c=>inView(c,"active"))?"active":"all");
  const rows = all.filter(c => inView(c, view) && [c.name,title(c.name),c.source_label,c.mode,c.status].join(" ").toLowerCase().includes(filter.trim().toLowerCase()));
  const sel = rows.find((c) => c.id === selected) ?? rows.find((c) => c.status === "running" && !c.scheduled) ?? rows[0];
  const limit = t.abandon_limit_pct;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5" data-testid="campaign-tiles">
        <KpiTile label="Calls placed today" icon={<PhoneOutgoing />} value={t.calls_placed_today} hint={`across ${t.running_campaigns} running campaign${t.running_campaigns === 1 ? "" : "s"}`} />
        <KpiTile label="Connect rate" icon={<PhoneCall />} value={t.connect_rate_pct} unit="percent"
          hint={t.best_time_lift_pts != null ? <><span className={t.best_time_lift_pts >= 0 ? "font-semibold text-success" : "font-semibold text-danger"}>{t.best_time_lift_pts >= 0 ? "▲" : "▼"} {Math.abs(t.best_time_lift_pts)} pts</span> with best-time dialling</> : "best-time lift shows after 20 calls each way"} />
        <KpiTile label="Conversions today" icon={<BadgeCheck />} value={t.conversions_today} hint={t.conversion_pct != null ? `${Math.round(t.conversion_pct)}% of calls placed` : "no calls placed yet"} />
        <KpiTile label="Handled end to end by AI" icon={<Bot />} value={t.ai_handled_pct} unit="percent" hint={t.ai_connected_today ? "people join only when needed" : "no AI agent calls today"} />
        <KpiTile label="Abandon rate" icon={<ShieldCheck />} value={t.abandon_rate_pct} unit="percent"
          hint={limit != null ? (t.abandon_rate_pct != null && t.abandon_rate_pct >= limit ? <span className="font-semibold text-danger">over the {limit}% compliance limit</span> : `inside the ${limit}% compliance limit`) : "no answered calls yet"} />
      </div>

      <div className="grid gap-4 xl:grid-cols-[1.8fr_1fr]">
        <Card className="flex min-w-0 flex-col p-5">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-[15px] font-semibold">All campaigns</h2>
            <Input className="max-w-56" type="search" placeholder="Find campaign or source" aria-label="Find campaign or source" value={filter} onChange={e=>setFilter(e.target.value)}/>
            <SegmentedControl<View> label="Which campaigns" value={view} onChange={setView}
              options={[{value:"all",label:"All"},{value:"draft",label:"Drafts"},{ value: "active", label: "Active" }, { value: "scheduled", label: "Scheduled" }, { value: "finished", label: "Finished" }]} />
          </div>
          {rows.length === 0 ? (
            <EmptyState icon={<Megaphone />} title={filter ? "No matching campaigns" : view === "all" ? "No campaigns yet" : view === "draft" ? "No drafts" : view === "active" ? "No campaign is calling now" : view === "scheduled" ? "Nothing scheduled" : "Nothing finished yet"}
              description={view === "active" ? "Launch one below: pick the customers, who calls, and when." : undefined} />
          ) : (
            <div className="overflow-x-auto scroll-thin">
              <Table>
                <thead><tr><Th>Campaign</Th><Th>Mode</Th><Th>Status</Th><Th>Progress</Th><Th className="text-right">Connect</Th><Th>Source</Th></tr></thead>
                <tbody>
                  {rows.map((c) => {
                    const f = c.figures;
                    const s = statusOf(c);
                    const m = MODES[c.mode] ?? { label: c.mode, tone: "info" as PillTone };
                    return (
                      <tr key={c.id} className={cn("cursor-pointer hover:bg-muted/40", sel?.id === c.id && "bg-muted/30")} onClick={() => setSelected(c.id)}>
                        <Td><button type="button" className="text-left font-medium hover:underline" onClick={(e) => { e.stopPropagation(); onOpen(c.id); }}>{title(c.name)}</button></Td>
                        <Td><StatusPill tone={m.tone}>{m.label}</StatusPill></Td>
                        <Td><StatusPill tone={s.tone} dot={s.dot}>{s.label}</StatusPill></Td>
                        <Td>
                          <div className="flex items-center gap-2 whitespace-nowrap">
                            <div className="h-1.5 w-14 overflow-hidden rounded-full bg-muted" role="img" aria-label={`${f?.called ?? 0} of ${f?.records ?? 0} called`}>
                              <div className="h-full rounded-full bg-primary" style={{ width: `${f?.records ? Math.min(100, (f.called / f.records) * 100) : 0}%` }} />
                            </div>
                            <span className="text-[12px] tabular text-muted-fg">{(f?.called ?? 0).toLocaleString()} / {(f?.records ?? 0).toLocaleString()}</span>
                          </div>
                        </Td>
                        <Td className="text-right tabular">{c.connect_rate_pct != null ? `${Math.round(c.connect_rate_pct)}%` : "–"}</Td>
                        <Td className="text-muted-fg">{c.source_label || "–"}</Td>
                      </tr>
                    );
                  })}
                </tbody>
              </Table>
            </div>
          )}
          <div ref={wizardRef} className="mt-auto pt-4">
            {isAdmin ? <LaunchWizard tid={tid} prefill={prefill} onOpen={onOpen} onLaunched={(id, scheduled) => { setFilter(""); setSelected(id); setView(scheduled ? "scheduled" : "active"); }} /> : null}
          </div>
        </Card>

        <div className="flex min-w-0 flex-col gap-4">
          {sel ? <SelectedFunnel c={sel} agentName={agentName(sel.ai_agent_id)} /> : <Card className="p-5"><EmptyState title={all.length?"No campaign selected":"No campaign yet"} /></Card>}
          {sel && <HourlyCard c={sel} />}
        </div>
      </div>
    </div>
  );
}

function SelectedFunnel({ c, agentName }: { c: OverviewCampaign; agentName?: string }) {
  const f = c.figures?.today;
  const s = statusOf(c);
  return (
    <Card className="p-5" data-testid="campaign-funnel">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h2 className="min-w-0 text-[15px] font-semibold">{title(c.name)}</h2>
        <div className="flex flex-wrap gap-1.5">
          {c.mode === "ai_agent" && <StatusPill tone="ai" icon={<Bot />}>{agentName} · AI agent</StatusPill>}
          <StatusPill tone={s.tone} dot={s.dot}>{s.label}</StatusPill>
        </div>
      </div>
      <p className="mb-3 mt-0.5 text-[12.5px] text-muted-fg">Each stage of the campaign so far today.</p>
      <Funnel steps={[
        { key: "called", label: "Numbers called", value: f?.numbers_called ?? 0 },
        { key: "live", label: "Answered", value: f?.live ?? 0 },
        { key: "right", label: "Right person", value: f?.right_party ?? 0 },
        { key: "won", label: "Converted", value: f?.converted ?? 0 },
      ]} />
      {c.mode === "ai_agent" && f && f.ai_connected > 0 && (
        <p className="mt-3 text-[12px] text-muted-fg">The AI agent finished {f.ai_contained.toLocaleString()} of {f.ai_connected.toLocaleString()} calls on its own; the rest went to people.</p>
      )}
    </Card>
  );
}

function HourlyCard({ c }: { c: OverviewCampaign }) {
  const hourly = c.figures?.hourly ?? [];
  const now = partsOf(new Date()).hour;
  const w = c.calling_window;
  const from = Math.min(w ? Number(w.start.slice(0, 2)) : 9, ...hourly.filter((h) => h.dials > 0).map((h) => h.hour));
  const to = Math.max(w ? Math.max(Number(w.end.slice(0, 2)) - (w.end.endsWith(":00") ? 1 : 0), from) : 20, ...hourly.filter((h) => h.dials > 0).map((h) => h.hour));
  const hours = Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const at = (h: number) => hourly.find((x) => x.hour === h);
  return (
    <Card className="flex flex-1 flex-col p-5" data-testid="campaign-hourly">
      <h2 className="mb-2 text-[15px] font-semibold">Calls per hour and pacing</h2>
      <StackedBars height={190}
        labels={hours.map((h) => String(h).padStart(2, "0"))} longLabels={hours.map((h) => `${String(h).padStart(2, "0")}:00 to ${String(h + 1).padStart(2, "0")}:00`)}
        series={[
          { key: "connected", label: "Connected", color: seriesColor(0), values: hours.map((h) => (h > now ? null : at(h)?.connected ?? 0)) },
          { key: "retry", label: "Not connected", color: "hsl(var(--muted-fg) / 0.35)", values: hours.map((h) => (h > now ? null : Math.max(0, (at(h)?.dials ?? 0) - (at(h)?.connected ?? 0)))) },
        ]}
        marker={now >= from && now <= to ? { after: now - from, label: "Now" } : undefined} totalLabel="Dials" />
      <dl className="mt-auto grid grid-cols-1 gap-x-6 gap-y-1.5 border-t border-border pt-3 text-[12.5px] sm:grid-cols-2 xl:grid-cols-1">
        <Kv k="Dialling speed" v={c.mode === "ai_agent" ? `${c.lines.toFixed(1)} lines per AI session` : `${c.lines.toFixed(1)} lines`} />
        <Kv k="Calling window" v={w ? `${w.start} to ${w.end}` : "Closed today"} />
        <Kv k="Do-not-call checked" v={(c.figures?.dials ?? 0) > 0 ? "On each attempt" : "Before every dial"} />
        <Kv k="Retries left" v={(c.figures?.retries_left ?? 0).toLocaleString()} />
      </dl>
    </Card>
  );
}

const Kv = ({ k, v }: { k: string; v: ReactNode }) => <div className="flex items-center justify-between gap-3"><dt className="text-muted-fg">{k}</dt><dd className="font-semibold tabular">{v}</dd></div>;

// ---------------------------------------------------------------- launch in three steps

type Step = 1 | 2 | 3;
// Customer lists that connected business systems offer (integrations GET audiences, build plan P4-10).
interface AudienceSystem {
  connection_id: string; connector: string; name: string; status: string; error?: string;
  audiences: Array<{ id: string; name: string; description?: string; size?: number | null }>;
}
interface AudienceMembers {
  system: string; name: string; total: number; no_phone: number; truncated: boolean;
  items: Array<{ phone: string; name?: string; external_ref?: string; fields?: Record<string, string> }>;
}
/** What the launch preview knows about the chosen customers. */
interface Origin { kind: "csv" | "topic" | "system"; system?: string; noPhone?: number; truncated?: boolean }

interface Draft {
  name: string; source: string; records: ReturnType<typeof csvToRecords>["records"]; file: string; origin?: Origin;
  who: "ai" | "people"; agent: string; queue: string; mode: string; language: string; brief: string;
  when: "now" | "at"; at: string; bestTime: boolean; attempts: string; crm: boolean; country: string; callerId: string; prompt: string;
}

function LaunchWizard({ tid, onLaunched, prefill, onOpen }: { tid: string; onOpen:(id:string)=>void; onLaunched: (id: string, scheduled:boolean) => void; prefill?: CampaignPrefill }) {
  const qc = useQueryClient();
  const agents = useRegistryAgents(tid);
  const routes = useQuery({
    queryKey: ["campaign-outbound", tid],
    queryFn: async () => {
      const result = await api<{ items: { enabled: boolean; allow_outbound: boolean }[] }>(`/tenants/${tid}/trunks`);
      return result.items.some(t => t.enabled && t.allow_outbound);
    },
    retry: false, staleTime: 30_000,
  });
  const queues = useQuery({ queryKey: ["acd", tid, "queues"], queryFn: () => svc<{ items: AcdQueue[] }>("acd", `tenants/${tid}/queues?limit=200`) });
  const [step, setStep] = useState<Step | null>(prefill ? 1 : null);
  const [warnings, setWarnings] = useState<Array<{ code: string; message: string }> | null>(null);
  const [created, setCreated] = useState<string | null>(null);
  const [draftIssue,setDraftIssue] = useState("");
  const [saving,setSaving] = useState(false);
  const leftOut = useRef(0); // do-not-call numbers the import left out
  const [d, setD] = useState<Draft>({
    name: slug(prefill?.name ?? ""), source: (prefill?.source ?? "").slice(0, 60), records: [], file: "", who: "ai", agent: "", queue: "", mode: "progressive", language: "", brief: (prefill?.brief ?? "").slice(0, 1000),
    when: "now", at: "", bestTime: true, attempts: "3", crm: true, country: "SA", callerId: "", prompt: "",
  });
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((s) => ({ ...s, [k]: v }));
  const file = useRef<HTMLInputElement>(null);
  // From an "Ask your contact center" answer (P4-15): the topic's customers with a phone number, the same
  // list the answer counted. A CSV chosen afterwards replaces them.
  const ref = prefill?.audience;
  const topicAudience = useQuery({
    queryKey: ["conv-intel", tid, "topic-audience", ref?.topic, ref?.from, ref?.to],
    queryFn: () => svc<TopicAudience>("conv-intel", `tenants/${tid}/insights/topics/${encodeURIComponent(ref!.topic)}/audience?${new URLSearchParams({ from: ref!.from, to: ref!.to, limit: "50000" })}`),
    enabled: !!ref, staleTime: Infinity, retry: 1,
  });
  useEffect(() => {
    const a = topicAudience.data;
    if (!a) return;
    const records = a.items.map((m) => ({
      phone: m.phone, external_ref: m.customer_id,
      fields: { ...(m.name ? { Name: m.name } : {}), Topic: a.label, "Calls about it": String(m.conversations) },
    }));
    setD((s) => s.file ? s : { ...s, records, file: `Call intelligence: ${a.label}`, source: s.source || `Call intelligence: ${a.label}`.slice(0, 60), origin: { kind: "topic" } });
  }, [topicAudience.data]);
  const fromTopic = !!ref && d.file.startsWith("Call intelligence: ") && d.records.length === (topicAudience.data?.items.length ?? -1);
  // From a connected business system (P4-10): e.g. invoices overdue 30 days, a Salesforce list view.
  const integrations = useServiceAvailable("integrations");
  const systems = useQuery({
    queryKey: ["integrations", tid, "audiences"],
    queryFn: () => svc<{ items: AudienceSystem[] }>("integrations", `tenants/${tid}/integrations/audiences`),
    enabled: integrations && step === 1, staleTime: 60_000, retry: false,
  });
  const listOpts = (systems.data?.items ?? []).flatMap((sys) => sys.audiences.map((a) => ({
    value: `${sys.connection_id}|${a.id}`, label: `${sys.name} · ${a.name}${a.size != null ? ` (${a.size.toLocaleString()})` : ""}`,
  })));
  const downSystems = (systems.data?.items ?? []).filter((sys) => sys.status !== "ok");
  const [pick, setPick] = useState("");
  const loadList = useMutation({
    mutationFn: (v: string) => {
      const i = v.indexOf("|");
      return svc<AudienceMembers>("integrations", `tenants/${tid}/integrations/audiences/${encodeURIComponent(v.slice(0, i))}/${encodeURIComponent(v.slice(i + 1))}/members?limit=50000`);
    },
    onSuccess: (m) => {
      const records = m.items.map((x) => ({
        phone: x.phone, ...(x.external_ref ? { external_ref: x.external_ref.slice(0, 200) } : {}),
        fields: { ...(x.name ? { Name: x.name } : {}), ...(x.fields ?? {}) },
      }));
      setD((s) => ({ ...s, records, file: `${m.system}: ${m.name}`.slice(0, 120), name: s.name || slug(m.name), source: m.system.slice(0, 60),
        origin: { kind: "system", system: m.system, noPhone: m.no_phone, truncated: m.truncated } }));
    },
    onError: (e) => { setPick(""); toast.error(`The list could not be read: ${errorText(e)}`); },
  });
  // Launch preview: how many of the chosen numbers are on do-not-call lists (dialer POST dnc/count). The import
  // leaves the same numbers out.
  const phones = useMemo(() => d.records.map((r) => r.phone), [d.records]);
  const dnc = useQuery({
    queryKey: ["dialer", tid, "dnc-count", d.country, phones],
    queryFn: () => svc<{ checked: number; invalid: number; do_not_call: number }>("dialer", `tenants/${tid}/dnc/count`, { method: "POST", body: { phones, default_country: d.country || undefined } }),
    enabled: phones.length > 0, staleTime: 30_000, retry: false,
  });
  const callable = dnc.data ? Math.max(dnc.data.checked - dnc.data.do_not_call, 0) : null;
  const pack = useCallingHours(tid, d.country.length===2?[d.country]:[]);
  const rules=pack.data?.[0]?.pack;
  const needsPrompt=d.who==="people" && d.mode!=="preview" && rules?.abandon_message_required;
  const needConsent=d.who==="ai"&&rules?.consent_required_for?.includes("ai_voice");
  const withoutConsent=needConsent? d.records.filter(r=>!r.consent?.ai_voice).length:0;
  const published = (agents.data?.items ?? []).filter((a) => a.status === "published");
  const queueOpts = (queues.data?.items ?? []).filter((q) => q.enabled!==false && q.number && (!q.channels || q.channels.includes("voice")))
    .map((q) => ({ value: q.id, label: `${q.display_name || q.name} (${q.number})` }));
  const agent = published.find((a) => a.agent_id === d.agent);
  const queue = queues.data?.items.find((q) => q.id === d.queue);

  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f) return;
    if(f.size>10*1024*1024){toast.error("Choose a CSV smaller than 10 MB.");return;}
    const { records, error, missingPhones } = csvToRecords(parseCsv(await f.text()));
    if (error) { toast.error(error); return; }
    if (missingPhones) toast.warning(`${missingPhones} rows without a phone number were left out.`);
    if (records.length > 50_000) { toast.error("Split the file: at most 50,000 rows per campaign launch."); return; }
    setPick("");
    setD((s) => ({ ...s, records, file: f.name, name: s.name || slug(f.name.replace(/\.csv$/i, "")), source: s.source || "CSV file", origin: { kind: "csv" } }));
  };

  const missing = d.prompt&&d.who==="people"&&d.mode!=="preview"&&!/^[A-Za-z0-9_./-]{1,120}$/.test(d.prompt) ? "Check the abandon message ID (step 3)." : loadList.isPending ? "Wait for the list to load." : !d.name ? "Name the campaign (step 1)." : !d.records.length ? "Choose the customers (step 1)." : d.who === "ai" && !agent ? "Choose the AI agent (step 2)."
    : d.who === "people" && !queueOpts.some(o=>o.value===d.queue) ? "Choose the queue of people (step 2)." : !/^[A-Z]{2}$/.test(d.country) ? "Enter the two-letter country code (step 3)." :
    !Number.isInteger(Number(d.attempts))||Number(d.attempts)<1||Number(d.attempts)>10 ? "Choose 1 to 10 attempts (step 3)." :
    d.callerId && !/^\+[1-9]\d{6,14}$/.test(d.callerId) ? "Use an international caller ID beginning with + (step 3)." :
    d.when==="at"&&d.at&&!(Date.parse(d.at)>Date.now()) ? "Choose a future date and time (step 3)." :
    needsPrompt&&!d.prompt.trim() ? "Enter the required abandon message ID (step 3)." :
    withoutConsent===d.records.length ? "No AI voice consent recorded. Supply consent_ai_voice for eligible contacts or choose people." :
    !dnc.data ? dnc.error ? "Do-not-call check failed. Review the country and retry." : "Checking do-not-call lists…" :
    callable===0 ? "No valid contacts remain after the do-not-call check." : !d.callerId ? "Set the number customers see (step 3)." : d.when === "at" && !d.at ? "Pick the start time (step 3)." : null;

  const launch = useMutation({
    mutationFn: async ({ack=false,draft=false}:{ack?:boolean;draft?:boolean}) => {
      setSaving(draft);
      if (!created && missing) throw new Error(missing);
      if(d.when==="at" && !(Date.parse(d.at)>Date.now()))throw new Error("Choose a future start time.");
      const list={ name: (d.file.replace(/\.csv$/i, "") || d.name).slice(0,100), records:d.records,...(d.origin?.kind==="system"?{source:"integration"}:{})};
      if(new Blob([JSON.stringify(list)]).size>10*1024*1024)throw new Error("This import exceeds 10 MB after conversion. Split the CSV and import the remaining rows from Imports.");
      let id = created;
      if (!id) {
        const body: Record<string, unknown> = {
          name: d.name, mode: d.who === "ai" ? "ai_agent" : d.mode, caller_id_number: d.callerId, default_country: d.country || undefined,
          max_attempts: Number(d.attempts) || 3, amd: { enabled: d.who === "ai" }, source: d.source || undefined, results_to_crm: d.crm,
          best_time: { enabled: d.bestTime, holdout_pct: 20 }, start_at: d.when === "at" && d.at ? new Date(d.at).toISOString() : undefined,
        };
        if (d.who === "ai") {
          body.ai_agent_id = d.agent;
          body.ai = { max_concurrent: 5, language: d.language || undefined, brief: d.brief || undefined };
        }
        if (d.who==="people"&&d.mode!=="preview"&&d.prompt.trim())body.abandon_prompt=d.prompt.trim();
        if (queue) { body.queue_id = queue.id; body.queue_number = queue.number; }
        const c = await svc<{ id: string }>("dialer", `tenants/${tid}/campaigns`, { method: "POST", body });
        id = c.id;
        setCreated(id);
        void qc.invalidateQueries({queryKey:["dialer",tid,"overview"]});
        const imp = await svc<{added:number; rejected_count?:number;rejected?:Array<{row:number;reason:string}>;duplicates?:number;do_not_call?:number}>("dialer", `tenants/${tid}/campaigns/${id}/lists`, {method:"POST",body:list});
        const rejected=imp.rejected_count??imp.rejected?.length??0;
        if(!imp.added||rejected>0){
          const examples=imp.rejected?.slice(0,3).map(r=>"Row "+r.row+" ("+r.reason+")").join(", ");
          throw new Error(`${imp.added} added, ${rejected} rejected, ${imp.duplicates??0} duplicates, ${imp.do_not_call??0} excluded. ${examples??""} Review the saved draft before starting.`);
        }
        leftOut.current = imp?.do_not_call ?? 0;
      }
      if(!draft) await svc("dialer", `tenants/${tid}/campaigns/${id}/start`, { method: "POST", body: ack ? { acknowledge_warnings: true } : {} });
      return id;
    },
    onSuccess: (id,{draft}) => {
      if(draft){void qc.invalidateQueries({queryKey:["dialer",tid]});toast.success("Draft saved. No calls placed.");onOpen(id);return;}
      const n = leftOut.current;
      const out = n ? ` · ${n.toLocaleString()} do-not-call ${n === 1 ? "number" : "numbers"} left out` : "";
      toast.success(d.when === "at" ? `${title(d.name)} is scheduled${out}` : `${title(d.name)} is calling${out}`);
      setWarnings(null); setCreated(null); setStep(null); setPick(""); leftOut.current = 0;
      setD((s) => ({ ...s, name: "", records: [], file: "", origin: undefined, brief: "", at: "", when: "now" }));
      void qc.invalidateQueries({ queryKey: ["dialer", tid] });
      onLaunched(id,d.when==="at");
    },
    onError: (e) => {
      if (e instanceof ApiError && e.code === "warnings") setWarnings((e.problem?.warnings as Array<{ code: string; message: string }>) ?? [{ code: "w", message: e.detail ?? e.title }]);
      else {const msg=e instanceof ApiError?errorText(e):e instanceof Error?e.message:"Campaign could not start.";setWarnings(null);setDraftIssue(msg);toast.error(msg);}
    },
    onSettled:()=>void qc.invalidateQueries({queryKey:["dialer",tid]}),
  });

  const box = (n: Step, head: string, main: ReactNode, sub: ReactNode) => (
    <button type="button" aria-expanded={step === n} aria-controls="wizard-step" onClick={() => setStep(step === n ? null : n)}
      className={cn("min-w-0 rounded-lg border p-3 text-left transition-colors hover:border-primary/50",
        step === n ? "border-primary bg-primary/5 ring-1 ring-primary/30" : n === 2 ? "border-ai/30 bg-ai/5" : "border-border bg-card")}>
      <div className={cn("text-[11px] font-semibold uppercase tracking-wide", n === 2 ? "text-ai" : "text-primary")}>{n} · {head}</div>
      <div className="mt-1 truncate text-[13.5px] font-semibold">{main}</div>
      <div className="mt-0.5 line-clamp-2 text-[12px] text-muted-fg">{sub}</div>
    </button>
  );
  const startText = d.when === "at" && d.at ? new Date(d.at).toLocaleString([], { timeZone: displayZone(), weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }) : "Now";

  return (
    <section className="border-t border-border pt-3" aria-label="New campaign" data-testid="launch-wizard">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <WandSparkles className="h-4 w-4 text-ai" aria-hidden />
        <h2 className="text-[14px] font-semibold">New campaign{missing || routes.data === false ? "" : " · ready to launch"}</h2>
        <Button variant="secondary" size="sm" className="ml-auto" disabled={!!missing||!!created||launch.isPending} loading={launch.isPending&&saving} onClick={()=>{setDraftIssue("");launch.mutate({draft:true})}}>Save draft</Button>
        <Button size="sm" disabled={!!missing||!!created||launch.isPending} title={missing ?? undefined} loading={launch.isPending&&!saving} onClick={() => {setDraftIssue("");launch.mutate({})}}><Rocket className="h-3.5 w-3.5" />Launch</Button>
      </div>
      {draftIssue&&<p role="alert" className="mb-2 text-sm text-danger">{draftIssue}</p>}
      {created&&!launch.isPending&&<div className="mb-3 flex flex-wrap items-center gap-2 text-sm">Saved as a draft. No calls placed.<Button size="sm" variant="secondary" onClick={()=>onOpen(created)}>Open draft</Button></div>}
      <fieldset disabled={launch.isPending||!!created} className="min-w-0">
      <div className="grid gap-2.5 md:grid-cols-3">
        {box(1, "Audience", d.records.length ? `${d.records.length.toLocaleString()} customers` : "Choose customers",
          d.records.length ? `${d.source || d.file} · ${dnc.data ? `${dnc.data.do_not_call.toLocaleString()} on do-not-call lists, left out` : "do-not-call numbers are left out"}` : "A CSV or a list from a connected system")}
        {box(2, "Who calls", d.who === "ai" ? (agent ? `${agent.name} · AI agent` : "An AI agent") : queue ? `${queue.display_name || queue.name} · people` : "People in a queue",
          d.who === "ai" ? `${agent?.languages?.join(" and ") ?? "Its languages"} · hands over to people on request` : `${title(d.mode)} dialling`)}
        {box(3, "Schedule", startText === "Now" ? "Start now" : startText,
          `${d.bestTime ? "Best time per customer" : "In list order"} · up to ${d.attempts || 3} attempts${d.crm ? " · results saved to CRM" : ""}`)}
      </div>
      {d.country&&rules?.country==="*"&&<p className="mt-2 text-xs text-muted-fg">{d.country} uses draft fallback rules. Check calling hours before launch.</p>}
      {dnc.error&&<Button size="sm" variant="secondary" onClick={()=>void dnc.refetch()}>Retry checks</Button>}
      {withoutConsent>0&&<p className="text-xs text-warning">{withoutConsent} contacts lack recorded AI voice consent.</p>}
      {routes.data === false && <p role="status" className="mt-2 text-[13px] text-warning">No outbound phone trunk is enabled. You can prepare drafts and lists. Enable a carrier route and confirm your caller ID before calling public numbers.</p>}
      {routes.isError && <p role="status" className="mt-2 text-[13px] text-muted-fg">Unable to verify outbound phone service. Confirm the carrier route before calling public numbers.</p>}
      {missing && <p className="mt-2 text-[12px] text-muted-fg">{missing}</p>}
      {step && (
        <div id="wizard-step" className="mt-3 rounded-lg border border-border p-4">
          {step === 1 && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Campaign name" htmlFor="wz-name" hint="Lower-case letters, digits and _."><Input id="wz-name" className="font-mono" value={d.name} onChange={(e) => set("name", slug(e.target.value))} placeholder="overdue_invoices_dec" /></Field>
              <Field label="Where the customers come from" htmlFor="wz-src" hint="Shown in the Source column, e.g. Oracle billing."><Input id="wz-src" value={d.source} maxLength={60} onChange={(e) => set("source", e.target.value)} /></Field>
              <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
                <input ref={file} type="file" accept=".csv,text/csv" className="hidden" onChange={onFile} aria-label="Customers CSV file" />
                <Button variant="secondary" onClick={() => file.current?.click()}><Upload className="h-4 w-4" />{d.file ? "Choose another CSV" : "Choose CSV"}</Button>
                <a href="data:text/csv;charset=utf-8,phone%2Cname%2Ctimezone%2Cexternal_ref%2Cconsent_ai_voice%0D%0A" download="campaign-template.csv" className="text-sm text-primary underline">CSV template</a>
                <span className="text-[12.5px] text-muted-fg">{d.origin?.kind === "csv" ? `${d.file}: ${d.records.length.toLocaleString()} customers` : "Needs a phone column; consent_ai_voice, timezone and external_ref are read; other columns are shown to the agent."}</span>
              </div>
              {integrations && (
                <div className="sm:col-span-2">
                  <Field label="Or a list from a connected system" htmlFor="wz-list"
                    hint={systems.isLoading ? "Loading the lists…" : systems.isError ? `The lists could not be loaded: ${errorText(systems.error)}`
                      : !listOpts.length ? "No connected system offers customer lists. Connect one in Integrations."
                      : downSystems.length ? `Not answering: ${downSystems.map((x) => x.name).join(", ")}.` : "Customers with a phone number; their details are shown to whoever calls."}>
                    <Select id="wz-list" value={pick} disabled={!listOpts.length || loadList.isPending} options={listOpts}
                      placeholder={loadList.isPending ? "Reading the list…" : "Choose a list"} onValueChange={(v) => { setPick(v); loadList.mutate(v); }} />
                  </Field>
                </div>
              )}
              {d.records.length > 0 && <AudiencePreview d={d} dnc={dnc.data} dncError={dnc.isError} callable={callable} />}
              {ref && (
                <p className="text-[12.5px] sm:col-span-2" role="status" data-testid="topic-audience">
                  {topicAudience.isLoading ? "Loading the customers from Call intelligence…"
                    : topicAudience.isError ? <span className="text-danger">The customers from Call intelligence could not be loaded: {errorText(topicAudience.error)}. Choose a CSV instead.</span>
                    : topicAudience.data && fromTopic ? <>
                        {`${topicAudience.data.customers.toLocaleString()} customers who contacted you about ${topicAudience.data.label} and have a phone number`}
                        {ref.expected != null && ref.expected !== topicAudience.data.customers ? ` (the answer counted ${ref.expected.toLocaleString()}; new conversations came in since)` : ""}
                        {topicAudience.data.truncated ? `. Only the newest ${topicAudience.data.items.length.toLocaleString()} are added.` : "."}
                      </>
                    : topicAudience.data && !fromTopic ? "The customers you chose replaced the customers from Call intelligence." : null}
                </p>
              )}
            </div>
          )}
          {step === 2 && (
            <div className="space-y-3">
              <SegmentedControl<"ai" | "people"> label="Who calls" value={d.who} onChange={(v) => set("who", v)}
                options={[{ value: "ai", label: <span className="inline-flex items-center gap-1"><Bot className="h-3.5 w-3.5" />AI agent</span> }, { value: "people", label: <span className="inline-flex items-center gap-1"><Users className="h-3.5 w-3.5" />People</span> }]} />
              {d.who === "ai" ? (
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="AI agent" htmlFor="wz-agent" hint={published.length ? "Only published agents take calls." : "Publish an agent on the AI agents page first."}>
                    <Select id="wz-agent" value={d.agent} onValueChange={(v) => set("agent", v)} placeholder={agents.isLoading ? "Loading…" : "Choose an agent"}
                      options={published.map((a) => ({ value: a.agent_id, label: a.name }))} />
                  </Field>
                  <Field label="People who take over (optional)" htmlFor="wz-fq" hint="When the AI is busy or the customer asks for a person.">
                    <Select id="wz-fq" value={d.queue} onValueChange={(v) => set("queue", v)} options={queueOpts} placeholder="The agent's own handover queue" />
                  </Field>
                  <Field label="Language to start in" htmlFor="wz-lang"><Select id="wz-lang" value={d.language || "agent"} onValueChange={(v) => set("language", v === "agent" ? "" : v)}
                    options={[{ value: "agent", label: "The agent's default" }, ...(agent?.languages ?? ["en", "ar"]).map((l) => ({ value: l, label: l === "ar" ? "Arabic" : l === "en" ? "English" : l }))]} /></Field>
                  <div className="sm:col-span-2"><Field label="What this campaign is about" htmlFor="wz-brief" hint="Added to the agent's instructions for these calls only. The AI says it is automated where the rules require it.">
                    <Textarea id="wz-brief" rows={3} maxLength={2000} value={d.brief} onChange={(e) => set("brief", e.target.value)} placeholder="Remind the customer that the invoice is overdue and offer to send a payment link." /></Field></div>
                </div>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Queue that takes answered calls" htmlFor="wz-q"><Select id="wz-q" value={d.queue} onValueChange={(v) => set("queue", v)} options={queueOpts} placeholder="Choose a queue" /></Field>
                  <Field label="Dialling" htmlFor="wz-mode"><Select id="wz-mode" value={d.mode} onValueChange={(v) => set("mode", v)}
                    options={["progressive", "predictive", "power", "preview"].map((m) => ({ value: m, label: title(m) }))} /></Field>
                </div>
              )}
            </div>
          )}
          {step === 3 && (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {d.who==="people"&&d.mode!=="preview"&&<Field label={needsPrompt?"Abandon message ID (required)":"Abandon message ID"} htmlFor="wz-prompt" hint="Played if no agent connects in time. Use a prompt installed on the PBX."><Input id="wz-prompt" value={d.prompt} onChange={e=>set("prompt",e.target.value)} /></Field>}
              <Field label="Start" htmlFor="wz-when" hint={zone()}><Select id="wz-when" value={d.when} onValueChange={(v) => set("when", v as "now" | "at")} options={[{ value: "now", label: "Now" }, { value: "at", label: "At a set time" }]} /></Field>
              {d.when === "at" && <Field label="Start at" htmlFor="wz-at"><Input id="wz-at" type="datetime-local" value={d.at} onChange={(e) => set("at", e.target.value)} /></Field>}
              <Field label="Number customers see" htmlFor="wz-cid"><Input id="wz-cid" value={d.callerId} onChange={(e) => set("callerId", e.target.value.trim())} placeholder="+966112000000" /></Field>
              <Field label="Country of the numbers" htmlFor="wz-cc" hint="Its calling hours, abandon limit and AI rules apply."><Input id="wz-cc" maxLength={2} value={d.country} onChange={(e) => set("country", e.target.value.toUpperCase())} /></Field>
              <Field label="Attempts per customer" htmlFor="wz-att"><Input id="wz-att" type="number" min={1} max={10} value={d.attempts} onChange={(e) => set("attempts", e.target.value)} /></Field>
              <label className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2.5"><span className="text-[13px]">Call each customer at their best time</span><Switch checked={d.bestTime} onCheckedChange={(v) => set("bestTime", v)} /></label>
              <label className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2.5"><span className="text-[13px]">Save every result to the CRM</span><Switch checked={d.crm} onCheckedChange={(v) => set("crm", v)} /></label>
            </div>
          )}
        </div>
      )}
      </fieldset>
      {warnings && (
        <div className="mt-3 rounded-lg border border-warning/40 bg-warning/5 p-3" role="alert">
          <div className="mb-1 text-[13px] font-semibold">Check these before it calls</div>
          <ul className="space-y-1">{warnings.map((w) => <li key={w.code + w.message} className="flex gap-2 text-[12.5px]"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />{w.message}</li>)}</ul>
          <div className="mt-2 flex gap-2"><Button size="sm" loading={launch.isPending} onClick={() => launch.mutate({ack:true})}><Rocket className="h-3.5 w-3.5" />Launch anyway</Button><Button size="sm" variant="secondary" disabled={launch.isPending} onClick={() => created&&onOpen(created)}>Not yet</Button></div>
        </div>
      )}
    </section>
  );
}

export interface CallingPack { abandon_message_required?:boolean; consent_required_for?:string[]; country: string; name: string; status: string; calling_hours?: Record<string, Array<{ start: string; end: string }>>; max_abandon_rate_pct?: number }
/** Calling hours of the countries the campaigns call (the compliance packs). */
/** The launch preview (P4-10): how many customers, how many are on do-not-call lists, and the first five. */
function AudiencePreview({ d, dnc, dncError, callable }: { d: Draft; dnc?: { checked: number; invalid: number; do_not_call: number }; dncError: boolean; callable: number | null }) {
  const sample = d.records.slice(0, 5);
  const cols = [...new Set(sample.flatMap((r) => Object.keys(r.fields ?? {})).filter((k) => k.toLowerCase() !== "name"))].slice(0, 2);
  const notes = [
    dnc ? `${dnc.do_not_call.toLocaleString()} on do-not-call lists (left out)` : dncError ? "Do-not-call numbers are left out when the list is added" : "Checking do-not-call lists…",
    dnc && d.records.length>dnc.invalid+dnc.checked ? `${d.records.length-dnc.invalid-dnc.checked} duplicate rows` : "",
    dnc && dnc.invalid ? `${dnc.invalid.toLocaleString()} not phone numbers (skipped)` : "",
    d.origin?.noPhone ? `${d.origin.noPhone.toLocaleString()} without a phone number in ${d.origin.system ?? "the system"} (skipped)` : "",
    d.origin?.truncated ? "Only the first 50,000 are added" : "",
  ].filter(Boolean);
  return (
    <div className="space-y-2 sm:col-span-2" data-testid="audience-preview">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px]" role="status">
        <span className="inline-flex items-center gap-1.5 font-semibold">{d.origin?.kind === "system" && <Database className="h-3.5 w-3.5 text-primary" aria-hidden />}
          {callable != null ? `${callable.toLocaleString()} customers to call` : `${d.records.length.toLocaleString()} customers`}</span>
        <span className="text-muted-fg">{`${d.file} · ${notes.join(" · ")}`}</span>
      </div>
      <Table aria-label="First customers in the list">
        <thead><tr><Th>Name</Th><Th>Phone</Th>{cols.map((c) => <Th key={c}>{c}</Th>)}</tr></thead>
        <tbody>
          {sample.map((r, i) => (
            <tr key={i}><Td>{r.fields?.Name ?? r.fields?.name ?? "—"}</Td><Td className="font-mono tabular-nums">{r.phone}</Td>{cols.map((c) => <Td key={c}>{r.fields?.[c] ?? ""}</Td>)}</tr>
          ))}
        </tbody>
      </Table>
    </div>
  );
}

export function useCallingHours(tid: string, countries: string[]) {
  const uniq = useMemo(() => [...new Set(countries.filter(Boolean))].sort(), [countries]);
  return useQuery({
    queryKey: ["dialer", tid, "packs", uniq.join(",")],
    queryFn: async () => Promise.all(uniq.map(async (cc) => ({ cc, pack: await svc<{ source: string; pack: CallingPack }>("dialer", `tenants/${tid}/packs/${cc}`).then((r) => r.pack).catch(() => null) }))),
    enabled: uniq.length > 0,
  });
}
