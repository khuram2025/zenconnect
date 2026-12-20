import {useSearchParams} from "react-router-dom";
import {NewCampaignChoice,VoiceBuilder,VoiceList} from "./VoiceAnnouncements";
import { publicPilot } from "@/lib/pilot";
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertTriangle, ArrowLeft, Ban, CheckCircle2, Clock, Flag, Megaphone, MoreHorizontal, Pause, Pencil, Play, Plus, ShieldCheck, Trash2, Upload, X,
} from "lucide-react";
import { ApiError, errorText } from "@/lib/api";
import { rolesIn, useMe, useTenantId } from "@/lib/session";
import type { Page } from "@/lib/types";
import { PilotBanner, PilotTools, pilotQueue, pilotDid, svc } from "./CampaignPilot";
import { CampaignsOverview, useCallingHours, useOverview, type CampaignPrefill } from "./CampaignsOverview";
import { ServiceGate } from "@/lib/svc";
import { dateTime, relative } from "@/lib/format";
import { cn } from "@/lib/cn";
import { csvToRecords, parseCsv } from "@/lib/csv";
import { ConfirmDelete, TableCard, Tabs, fe } from "@/components/admin";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { EmptyState, PageHeader, Skeleton, Table, Td, Th } from "@/components/ui/misc";

// ---- dialer service shapes (services/dialer/openapi.yaml) ----
type Status = "draft" | "running" | "paused" | "completed" | "archived";
type Mode = "preview" | "progressive" | "power" | "predictive" | "ai_agent";
interface Disposition { code: string; label: string; final?: boolean; success?: boolean; callback?: boolean; dnc?: boolean; retry_as?: string }
interface RetryRule { after_minutes?: number; max?: number }
interface Campaign {
  id: string; name: string; description?: string; mode: Mode; status: Status; status_reason?: string; queue_id?: string; queue_number?: string;
  caller_id_number?: string; caller_id_name?: string; default_country?: string; priority?: number; ring_timeout_seconds?: number;
  abandon_prompt?: string; amd?: { enabled?: boolean; machine_action?: "hangup" | "play"; prompt?: string }; ai_voice?: boolean;
  pacing?: { lines_per_agent?: number; max_lines?: number; target_abandon_pct?: number; wrap_seconds?: number };
  max_attempts?: number; retry?: Record<string, RetryRule>; dispositions?: Disposition[]; dnc_lists?: string[];
  preview_seconds?: number; preview_auto_dial?: boolean; created_at: string; updated_at: string;
  ai_agent_id?: string; ai?: { max_concurrent?: number; language?: string; brief?: string }; best_time?: { enabled?: boolean; holdout_pct?: number };
  results_to_crm?: boolean; start_at?: string; source?: string;
}
interface Stats {
  records?: Record<string, number>;
  live?: {
    mode: Mode; effective_mode?: string; pacing_note?: string; in_flight?: number; waiting_live?: number; previews_open?: number;
    agents?: { available?: number; on_call?: number; wrap_up?: number; logged_in?: number; avg_talk_seconds?: number } | null;
    answer_rate?: number; abandon?: { window?: string; live_answers?: number; abandoned?: number; rate_pct?: number; limit_pct?: number };
    today?: Record<string, number>;
  } | null;
}
interface Rec {
  id: string; phone: string; status: string; attempts: number; last_outcome?: string; last_attempt_at?: string; next_attempt_at?: string;
  block_reason?: string; callback_at?: string; fields?: Record<string, unknown>; external_ref?: string; priority?: number;
}
interface Attempt {
  id: string; phone: string; attempt_no: number; created_at: string; outcome?: string; agent_extension?: string; talk_seconds?: number;
  disposition?: string; disposition_note?: string; amd_result?: string; block_reason?: string; abandoned?: boolean;
  ai_outcome?: "contained" | "handoff" | "abandoned" | "error"; ai_flow_outcome?: string; ai_disclosed?: boolean; ai_summary?: string;
  best_time_group?: string; crm_status?: "pending" | "written" | "failed" | "skipped"; crm_ref?: string;
}
interface List { id: string; name: string; source: string; added: number; rejected: number; created_at: string }
interface Decision { ok: boolean; reason?: string; retry_at?: string }
interface Warning { code: string; message: string }
interface AcdQueue { id: string; name: string; display_name: string; number: string | null; channels?: string[];enabled?:boolean }

const STATUS: Record<Status, { label: string; tone: "neutral" | "success" | "warning" | "primary" }> = {
  draft: { label: "Draft", tone: "neutral" },
  running: { label: "Running", tone: "success" },
  paused: { label: "Paused", tone: "warning" },
  completed: { label: "Completed", tone: "primary" },
  archived: { label: "Archived", tone: "neutral" },
};
const MODE: Record<Mode, { label: string; help: string }> = {
  preview: { label: "Preview", help: "The agent sees the customer first, then dials." },
  progressive: { label: "Progressive", help: "One call per free agent. Nobody waits on a silent line." },
  power: { label: "Power", help: "A fixed number of lines per agent." },
  predictive: { label: "Predictive", help: "Dials ahead of agents from answer rates, within the abandon limit." },
  ai_agent: { label: "AI agent", help: "An AI agent takes every answered call and hands over to a person when needed." },
};
/** Modes people pick in the campaign dialog; AI agent campaigns are launched from the wizard. */
const PEOPLE_MODES: Mode[] = ["preview", "progressive", "power", "predictive"];
const AI_OUTCOME: Record<string, string> = { contained: "AI finished the call", handoff: "AI handed over to a person", abandoned: "Customer hung up on the AI", error: "AI call failed" };
const CRM: Record<string, { label: string; tone: "neutral" | "success" | "warning" | "danger" }> = {
  pending: { label: "CRM pending", tone: "neutral" }, written: { label: "In CRM", tone: "success" }, failed: { label: "CRM failed", tone: "danger" }, skipped: { label: "CRM skipped", tone: "neutral" },
};
const OUTCOME: Record<string, string> = {
  connected: "Connected", abandoned: "Abandoned", no_answer: "No answer", busy: "Busy", machine: "Answering machine", invalid_number: "Invalid number",
  failed: "Failed", no_route: "No route", lost: "Lost", skipped: "Skipped", blocked: "Blocked", preview_ended: "Preview ended", caller_hung_up: "Hung up",
};
const REASON: Record<string, string> = {
  dnc: "On a do-not-call list", no_consent: "No consent recorded", outside_hours: "Outside calling hours", holiday: "Public holiday",
  daily_cap: "Daily attempt limit reached", weekly_cap: "Weekly attempt limit reached", too_soon: "Too soon after the last attempt",
  abandon_cooldown: "Waiting after an abandoned call", mode_not_allowed: "This dialing mode is not allowed there", unknown_country: "Unknown country",
  bad_timezone: "Unknown time zone", no_caller_id: "No caller ID set", no_abandon_message: "No abandon message set",
};
const REJECT: Record<string, string> = { invalid_phone: "not a valid phone number", missing_phone: "no phone number", invalid_timezone:"unknown time zone", invalid_priority: "priority must be 0 to 9" };
const base = (tid: string) => `tenants/${tid}`;
/** "24h0m0s" or "720h0m0s" (Go durations) as "24 h" or "30 days". */
const windowText = (w: string) => { const h = Number(/^(\d+)h/.exec(w)?.[1]); return !h ? w : h % 24 === 0 && h > 24 ? `${h / 24} days` : `${h} h`; };
/** Campaign names are ids (lower-case letters, digits and _); people see them with spaces. */
const title = (name: string) => { const t = name.replace(/_/g, " "); return t.charAt(0).toUpperCase() + t.slice(1); };
const slug = (v: string) => v.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^[^a-z]+/, "").replace(/_{2,}/g, "_").slice(0, 40);

export function CampaignsPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const isAdmin = rolesIn(me).has("tenant_admin") && (!publicPilot || me?.user.extension==="1001");
  const voiceAccess = isAdmin && publicPilot;
  const [search,setSearch]=useSearchParams();
  const tab=voiceAccess&&search.get("view")==="voice"?"voice":search.get("view")==="dnc"?"dnc":"campaigns";
  const setTab=(next:"campaigns"|"voice"|"dnc")=>setSearch(p=>{if(next==="campaigns")p.delete("view");else p.set("view",next);return p},{replace:true});
  const [builder,build]=useState<"type"|"voice"|null>(null);
  const startNew=()=>voiceAccess?build("type"):setEditing({});
  const openId=search.get("campaign");
  const setOpenId=(id:string|null)=>setSearch(p=>{if(id)p.set("campaign",id);else p.delete("campaign");return p;});
  const [browse,setBrowse]=useState(false);
  const [editing, setEditing] = useState<{ campaign?: Campaign } | null>(null);
  // Outside the pilot the campaigns tab is the overview of the sales deck (P4-13): tiles, table, funnel,
  // calls per hour and the three-step launch. "New campaign" jumps to that launch.
  const wizardRef = useRef<HTMLDivElement>(null);
  const [hoursOpen, setHoursOpen] = useState(false);
  // ?new=1&name=&source=&brief= (from an "Ask your contact center" next step) opens the launch prefilled;
  // &topic=&from=&to=&customers= also loads that topic's customers as the audience (P4-15).
  const [prefill] = useState<CampaignPrefill | undefined>(() => {
    if (search.get("new") !== "1" || publicPilot) return undefined;
    const topic = search.get("topic"), from = search.get("from"), to = search.get("to"), n = Number(search.get("customers"));
    return { name: search.get("name") ?? "", source: search.get("source") ?? "", brief: search.get("brief") ?? "",
      audience: topic && from && to ? { topic, from, to, expected: Number.isFinite(n) && n > 0 ? n : undefined } : undefined };
  });
  useEffect(() => {
    if (!prefill) return;
    setSearch((p) => { for (const k of ["new", "name", "source", "brief", "topic", "from", "to", "customers"]) p.delete(k); return p; }, { replace: true });
    const t = setTimeout(() => wizardRef.current?.scrollIntoView({ behavior: "smooth", block: "center" }), 300);
    return () => clearTimeout(t);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const newCampaign = () => {
    if (publicPilot) return startNew();
    setBrowse(false);
    if (tab !== "campaigns") setTab("campaigns");
    requestAnimationFrame(() => { wizardRef.current?.scrollIntoView({ behavior: "smooth", block: "center" }); wizardRef.current?.querySelector<HTMLElement>("input:not([disabled]),textarea:not([disabled]),button:not([disabled])")?.focus({ preventScroll: true }); });
  };
  const headerActions = publicPilot
    ? isAdmin && tab !== "dnc" && <Button onClick={startNew}><Plus className="h-4 w-4" />New campaign</Button>
    : <div className="flex flex-wrap gap-2">
        <Button variant="secondary" onClick={()=>{setTab("campaigns");setBrowse(!browse);}}>{browse?"Overview":"Manage campaigns"}</Button>
        {isAdmin&&<Button variant="secondary" onClick={startNew}>Advanced draft</Button>}
        <Button variant="secondary" onClick={() => setTab("dnc")}><Ban className="h-4 w-4" />Do-not-call list</Button>
        <Button variant="secondary" onClick={() => setHoursOpen(true)}><Clock className="h-4 w-4" />Calling hours</Button>
        {isAdmin && <Button onClick={newCampaign}><Plus className="h-4 w-4" />New campaign</Button>}
      </div>;

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      {openId ? (
        <ServiceGate service="dialer">
          <CampaignView key={openId} tid={tid} id={openId} isAdmin={isAdmin} onBack={() => setOpenId(null)} onEdit={(c) => setEditing({ campaign: c })} />
        </ServiceGate>
      ) : (
        <>
          <PageHeader
            title="Outbound campaigns"
            description={publicPilot?"Manage automated test calls, watch outcomes and review bilingual AI recommendations.":"Call lists of customers with preview, progressive, power or predictive dialing. Do-not-call lists, calling hours and abandon limits are checked before every dial."}
            actions={headerActions}
          />
          <ServiceGate service="dialer">
            {publicPilot && tab==="campaigns" && <PilotBanner/>}
            <div className="overflow-x-auto"><Tabs<"campaigns"|"voice"|"dnc"> value={tab} onChange={setTab} tabs={[{ id: "campaigns", label: "Campaigns" }, ...(voiceAccess?[{id:"voice" as const,label:"Voice announcements"}]:[]), { id: "dnc", label: "Do not call" }]} /></div>
            {tab === "campaigns" ? (publicPilot || browse ? <CampaignList tid={tid} isAdmin={isAdmin} onOpen={setOpenId} onNew={startNew} /> : <CampaignsOverview tid={tid} isAdmin={isAdmin} onOpen={setOpenId} wizardRef={wizardRef} prefill={prefill} />) : tab==="voice" && voiceAccess ? <VoiceList tid={tid}/> : <DncTab tid={tid} isAdmin={isAdmin} />}
          </ServiceGate>
        </>
      )}
      {voiceAccess && builder==="type" && <NewCampaignChoice close={()=>build(null)} voice={()=>build("voice")} agent={()=>{build(null);setTab("campaigns");setEditing({})}}/>}
      {voiceAccess && builder==="voice" && <VoiceBuilder tid={tid} close={()=>build(null)} done={()=>{build(null);setTab("voice")}}/>}
      {hoursOpen && <CallingHoursDialog tid={tid} onClose={() => setHoursOpen(false)} />}
      {editing && <CampaignDialog tid={tid} campaign={editing.campaign} onClose={(c) => { setEditing(null); if (c && !editing.campaign) setOpenId(c.id); }} />}
    </div>
  );
}

// ---------------------------------------------------------------- calling hours

const DAY_LABEL: Record<string, string> = { sun: "Sun", mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat" };
const DAY_ORDER = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

/** The calling hours of every country the campaigns call, from the compliance packs the dialer checks before each dial. */
function CallingHoursDialog({ tid, onClose }: { tid: string; onClose: () => void }) {
  const overview = useOverview(tid);
  const countries = useMemo(() => (overview.data?.campaigns ?? []).map((c) => c.default_country ?? "").filter(Boolean), [overview.data]);
  const packs = useCallingHours(tid, ["SA",...countries]);
  const rows = packs.data ?? [];
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title="Calling hours" description="The dialer never calls outside these hours, in the customer's local time. Each country's rules come from its compliance pack."
      footer={<Button variant="secondary" onClick={onClose}>Close</Button>}>
      {packs.isLoading || overview.isLoading ? <Skeleton className="h-32" /> : rows.length === 0 ? <EmptyState title="No country rules loaded" /> : (
        <div className="space-y-4">
          {rows.map(({ cc, pack }) => (
            <div key={cc} data-testid={`hours-${cc}`}>
              <div className="mb-1.5 flex items-center gap-2 text-[13px] font-semibold">{cc} · {pack?.name ?? "Rules unavailable"} {pack?.country==="*"?"(fallback)":""} <Badge tone={pack?.status === "reviewed" ? "success" : "warning"}>{pack?.status === "reviewed" ? "Reviewed" : "Draft rules"}</Badge></div>
              {!pack ? <p className="text-[12.5px] text-muted-fg">No rules for {cc}: calls there are blocked.</p> : (
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[12.5px]">
                  {DAY_ORDER.map((d) => (
                    <div key={d} className="contents">
                      <dt className="text-muted-fg">{DAY_LABEL[d]}</dt>
                      <dd className="tabular">{pack.calling_hours?.[d]?.length ? pack.calling_hours[d].map((w) => `${w.start}–${w.end}`).join(", ") : "No calls"}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          ))}
        </div>
      )}
    </Dialog>
  );
}

// ---------------------------------------------------------------- list

function useStartFlow(tid: string) {
  const qc = useQueryClient();
  const [warn, setWarn] = useState<{ c: Campaign; warnings: Warning[] } | null>(null);
  const start = useMutation({
    mutationFn: ({ c, ack }: { c: Campaign; ack?: boolean }) => svc("dialer", `${base(tid)}/campaigns/${c.id}/start`, { method: "POST", body: ack ? { acknowledge_warnings: true } : {} }),
    onSuccess: (_r, { c }) => { toast.success(`${title(c.name)} is running`); setWarn(null); qc.invalidateQueries({ queryKey: ["dialer", tid] }); },
    onError: (e, { c }) => {
      if (e instanceof ApiError && e.code === "warnings") {
        const list = e.problem?.warnings as Warning[] | undefined;
        setWarn({ c, warnings: list?.length ? list : [{ code: "warnings", message: e.detail ?? e.title }] });
      } else toast.error(errorText(e));
    },
  });
  const dialog = warn && (
    <Dialog open onOpenChange={(v) => !v && setWarn(null)} title={`Start ${title(warn.c.name)} anyway?`} description="These won't stop the campaign, but check them first."
      footer={<><Button variant="secondary" onClick={() => setWarn(null)}>Cancel</Button><Button loading={start.isPending} onClick={() => start.mutate({ c: warn.c, ack: true })}><Play className="h-4 w-4" />Start anyway</Button></>}>
      <ul className="space-y-2">
        {warn.warnings.map((w) => <li key={w.code + w.message} className="flex gap-2 text-[13px]"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />{w.message}</li>)}
      </ul>
    </Dialog>
  );
  return { start, dialog };
}

function useStatusAction(tid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ c, action }: { c: Campaign; action: "pause" | "complete" | "archive" }) => svc("dialer", `${base(tid)}/campaigns/${c.id}/${action}`, { method: "POST", body: {} }),
    onSuccess: (_r, { c, action }) => { toast.success(`${title(c.name)} ${action === "pause" ? "paused" : action === "complete" ? "completed" : "archived"}`); qc.invalidateQueries({ queryKey: ["dialer", tid] }); },
    onError: (e) => toast.error(errorText(e)),
  });
}

function CampaignList({ tid, isAdmin, onOpen, onNew }: { tid: string; isAdmin: boolean; onOpen: (id: string) => void; onNew: () => void }) {
  const [status, setStatus] = useState<"" | Status>("");
  const list=usePaged<Campaign>(["dialer",tid,"campaigns",status],cur=>`${base(tid)}/campaigns?limit=200${status?"&status="+status:""}${cur?"&cursor="+encodeURIComponent(cur):""}`,15000);
  const queues = useQueues(tid);
  const qname = (id?: string) => queues.data?.items.find((q) => q.id === id)?.display_name;
  const { start, dialog } = useStartFlow(tid);
  const act = useStatusAction(tid);
  const items = (list.data?.pages.flatMap(x=>x.items??[]) ?? []).filter((c) => status || c.status !== "archived");

  return (
    <>
      <TableCard
        loading={list.isLoading}
        toolbar={<div className="w-48"><Select value={status || "all"} onValueChange={(v) => setStatus(v === "all" ? "" : (v as Status))} options={[{ value: "all", label: "All but archived" }, ...(Object.keys(STATUS) as Status[]).map((s) => ({ value: s, label: STATUS[s].label }))]} /></div>}
        empty={list.error ? <EmptyState icon={<AlertTriangle />} title="Campaigns could not be loaded" description={errorText(list.error)} />
          : items.length === 0 ? <EmptyState icon={<Megaphone />} title="No campaigns yet" description={publicPilot?"Create a progressive campaign and add VM test contacts to try the dialer.":"Create a campaign, import a CSV of numbers, and start it. Agents in its queue take the answered calls."} action={isAdmin && !publicPilot && <Button onClick={onNew}><Plus className="h-4 w-4" />New campaign</Button>} /> : null}
      >
        <Table>
          <thead><tr><Th>Campaign</Th><Th>Mode</Th><Th>Queue</Th><Th>Status</Th><Th>Updated</Th><Th className="w-40" /></tr></thead>
          <tbody>
            {items.map((c) => (
              <tr key={c.id} className="cursor-pointer hover:bg-muted/40" onClick={() => onOpen(c.id)}>
                <Td><div className="font-medium">{title(c.name)}</div>{c.description && <div className="max-w-md truncate text-[12px] text-muted-fg">{c.description}</div>}</Td>
                <Td>{MODE[c.mode]?.label ?? c.mode}{c.ai_voice && <Badge tone="info" className="ml-1.5">AI voice</Badge>}</Td>
                <Td>{qname(c.queue_id) ?? c.queue_number ?? "–"}</Td>
                <Td><Badge tone={STATUS[c.status].tone}>{STATUS[c.status].label}</Badge></Td>
                <Td className="text-muted-fg">{relative(c.updated_at)}</Td>
                <Td onClick={(e) => e.stopPropagation()} className="text-right">
                  {(!publicPilot||isAdmin) && (c.status === "draft" || c.status === "paused") && <Button size="sm" variant="secondary" loading={start.isPending && start.variables?.c.id === c.id} onClick={() => start.mutate({ c })}><Play className="h-3.5 w-3.5" />{c.status === "draft" ? "Start" : "Resume"}</Button>}
                  {(!publicPilot||isAdmin) && c.status === "running" && <Button size="sm" variant="secondary" loading={act.isPending && act.variables?.c.id === c.id} onClick={() => act.mutate({ c, action: "pause" })}><Pause className="h-3.5 w-3.5" />Pause</Button>}
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </TableCard>
      {list.hasNextPage&&<Button className="mt-3" variant="secondary" loading={list.isFetchingNextPage} onClick={()=>void list.fetchNextPage()}>More campaigns</Button>}
      {dialog}
    </>
  );
}

function useQueues(tid: string) {
  return useQuery({ queryKey: ["acd", tid, "queues"], queryFn: () => svc<Page<AcdQueue>>("acd", `tenants/${tid}/queues?limit=200`) });
}

// ---------------------------------------------------------------- one campaign

function CampaignView({ tid, id, isAdmin, onBack, onEdit }: { tid: string; id: string; isAdmin: boolean; onBack: () => void; onEdit: (c: Campaign) => void }) {
  const qc = useQueryClient();
  const c = useQuery({ queryKey: ["dialer", tid, "campaign", id], queryFn: () => svc<Campaign>("dialer", `${base(tid)}/campaigns/${id}`),refetchInterval:10000 });
  const stats = useQuery({ queryKey: ["dialer", tid, "stats", id], queryFn: () => svc<Stats>("dialer", `${base(tid)}/campaigns/${id}/stats`), refetchInterval: 5000 });
  const queues = useQueues(tid);
  const { start, dialog } = useStartFlow(tid);
  const act = useStatusAction(tid);
  const [tab, setTab] = useState<"records" | "attempts" | "lists" | "check">("records");
  const [deleting, setDeleting] = useState(false);
  const remove = useMutation({
    mutationFn: () => svc("dialer", `${base(tid)}/campaigns/${id}`, { method: "DELETE" }),
    onSuccess: () => { toast.success("Campaign deleted"); qc.invalidateQueries({ queryKey: ["dialer", tid] }); onBack(); },
    onError: (e) => { setDeleting(false); toast.error(errorText(e)); },
  });

  if (c.isLoading) return <div className="space-y-4"><Skeleton className="h-16" /><Skeleton className="h-28" /><Skeleton className="h-72" /></div>;
  if (c.error || !c.data) return <Card><EmptyState icon={<AlertTriangle />} title="This campaign could not be loaded" description={errorText(c.error)} action={<Button variant="secondary" onClick={onBack}>Back</Button>} /></Card>;
  const k = c.data;
  const r = stats.data?.records ?? {};
  const total = Object.values(r).reduce((a, b) => a + b, 0);
  const done = (r.done??0)+(r.blocked??0)+(r.cancelled??0);
  const scheduled=k.status==="running" && k.start_at && Date.parse(k.start_at)>Date.now();
  const pending=(r.due??0)+(r.scheduled??0)+(r.dialing??0);
  const live = stats.data?.live;
  const abandon = live?.abandon;
  const queue = queues.data?.items.find((q) => q.id === k.queue_id);

  return (
    <>
      <button type="button" onClick={onBack} className="mb-4 inline-flex items-center gap-1 text-[13px] text-muted-fg hover:text-fg"><ArrowLeft className="h-4 w-4" />All campaigns</button>
      <div className="mb-6 flex flex-wrap items-start gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h1 className="truncate text-[22px] font-semibold tracking-tight">{title(k.name)}</h1>
            <Badge tone={STATUS[k.status].tone}>{scheduled?"Scheduled":STATUS[k.status].label}</Badge>
          </div>
          <p className="mt-1 text-[13px] text-muted-fg">
            {k.mode === "ai_agent" ? `AI agent ${k.ai_agent_id ?? ""} answers` : `${MODE[k.mode]?.label ?? k.mode} dialing`}{queue ? ` into ${queue.display_name}` : ""}{k.caller_id_number ? ` · shows ${k.caller_id_number}` : ""}{k.default_country ? ` · ${k.default_country}` : ""}
            {k.start_at && <span> · {Date.parse(k.start_at)>Date.now()?"Starts":"Scheduled for"} {dateTime(k.start_at)}</span>}
            {k.status_reason && !/^by [0-9a-f-]{36}$/i.test(k.status_reason) ? ` · ${k.status_reason}` : ""}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {(!publicPilot||isAdmin) && (k.status === "draft" || k.status === "paused") && <Button disabled={!stats.data||!pending} title={!pending?"Import pending numbers before starting":undefined} loading={start.isPending} onClick={() => start.mutate({ c: k })}><Play className="h-4 w-4" />{k.status === "draft" ? "Start" : "Resume"}</Button>}
          {(!publicPilot||isAdmin) && k.status === "running" && <Button variant="secondary" loading={act.isPending} onClick={() => act.mutate({ c: k, action: "pause" })}><Pause className="h-4 w-4" />Pause</Button>}
          {isAdmin && (
            <Menu>
              <MenuTrigger asChild><Button variant="secondary" size="icon" aria-label="More"><MoreHorizontal className="h-4 w-4" /></Button></MenuTrigger>
              <MenuContent>
                {(k.status==="draft"||k.status==="paused")&&<MenuItem icon={<Pencil className="h-4 w-4" />} onSelect={() => onEdit(k)}>Edit</MenuItem>}
                {(k.status === "running" || k.status === "paused") && <MenuItem icon={<Flag className="h-4 w-4" />} onSelect={() => act.mutate({ c: k, action: "complete" })}>Mark completed</MenuItem>}
                {k.status === "completed" && <MenuItem icon={<CheckCircle2 className="h-4 w-4" />} onSelect={() => act.mutate({ c: k, action: "archive" })}>Archive</MenuItem>}
                {k.status !== "running" && <><MenuSeparator /><MenuItem danger icon={<Trash2 className="h-4 w-4" />} onSelect={() => setDeleting(true)}>Delete</MenuItem></>}
              </MenuContent>
            </Menu>
          )}
        </div>
      </div>

      {stats.error&&<p role="alert" className="mb-3 text-sm text-danger">Status unavailable. {errorText(stats.error)}</p>}
      {!stats.error&&stats.data&&!pending&&k.status!=="completed"&&k.status!=="archived"&&<div className="mb-4 flex flex-wrap items-center gap-3 text-sm">{total?"No pending contacts remain.":"Import a list to start calling."}{isAdmin&&<Button size="sm" variant="secondary" onClick={()=>setTab("lists")}>Go to imports</Button>}</div>}
      <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-6">
        <Tile label="Progress" value={total ? `${Math.round((done / total) * 100)}%` : "–"} sub={`${done.toLocaleString()} of ${total.toLocaleString()} processed`}>
          {total > 0 && <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full bg-primary" style={{ width: `${(done / total) * 100}%` }} /></div>}
        </Tile>
        <Tile label="Due now" value={(scheduled ? 0 : r.due ?? 0).toLocaleString()} sub={`${((r.scheduled ?? 0)+(scheduled?(r.due??0):0)).toLocaleString()} scheduled later`} />
        <Tile label="Blocked" value={(r.blocked ?? 0).toLocaleString()} sub="By do-not-call or rules" />
        <Tile label="Dialing" value={String(live?.in_flight ?? 0)} sub={k.mode === "preview" ? `${live?.previews_open ?? 0} previews open` : `${live?.waiting_live ?? 0} answered, waiting`} />
        <Tile label="Agents" value={live?.agents ? `${live.agents.available ?? 0} free` : "–"} sub={live?.agents ? `${live.agents.on_call ?? 0} on call · ${live.agents.logged_in ?? 0} logged in` : k.status === "running" ? "No agent data yet" : "Not running"} />
        <Tile label="Abandon rate" value={abandon?.rate_pct != null ? `${abandon.rate_pct.toFixed(1)}%` : "–"} sub={abandon?.limit_pct != null ? `Limit ${abandon.limit_pct}%${abandon.window ? ` over ${windowText(abandon.window)}` : ""}` : "No answered calls yet"}
          tone={abandon?.rate_pct != null && abandon.limit_pct != null && abandon.rate_pct >= abandon.limit_pct * 0.8 ? "warning" : undefined} />
      </div>
      {live?.pacing_note && <p className="-mt-3 mb-5 text-[12.5px] text-muted-fg">Pacing: {live.effective_mode && live.effective_mode !== live.mode ? `${live.effective_mode} for now. ` : ""}{live.pacing_note}</p>}

      {publicPilot&&isAdmin&&<PilotTools key={id} id={id} tid={tid} status={k.status}/>}
      <Tabs value={tab} onChange={setTab} tabs={[{ id: "records", label: "Numbers" }, { id: "attempts", label: "Call attempts" }, { id: "lists", label: "Imports" }, { id: "check", label: "Can we call?" }]} />
      {tab === "records" && <RecordsTab tid={tid} id={id} isAdmin={isAdmin && k.status!=="completed"&&k.status!=="archived"} />}
      {tab === "attempts" && <AttemptsTab tid={tid} c={k} />}
      {tab === "lists" && <ListsTab tid={tid} c={k} isAdmin={isAdmin} />}
      {tab === "check" && <CheckTab tid={tid} id={id} />}
      {dialog}
      <ConfirmDelete open={deleting} title={`Delete ${title(k.name)}?`} description="Its imported numbers, attempts and outcomes are deleted too. Reports keep what already happened." busy={remove.isPending} onCancel={() => setDeleting(false)} onConfirm={() => remove.mutate()} />
    </>
  );
}

function Tile({ label, value, sub, tone, children }: { label: string; value: string; sub?: string; tone?: "warning"; children?: ReactNode }) {
  return (
    <Card className="p-4">
      <div className="text-[12px] font-medium text-muted-fg">{label}</div>
      <div className={cn("mt-1 text-[22px] font-semibold leading-tight tracking-tight tabular", tone === "warning" && "text-warning")}>{value}</div>
      {sub && <div className="mt-0.5 truncate text-[11.5px] text-muted-fg">{sub}</div>}
      {children}
    </Card>
  );
}

function usePaged<T>(key: unknown[], url: (cursor: string) => string, refetch?: number) {
  return useInfiniteQuery({
    queryKey: key,
    initialPageParam: "",
    queryFn: ({ pageParam }) => svc<Page<T>>("dialer", url(pageParam)),
    getNextPageParam: (p) => p.next_cursor ?? undefined,
    refetchInterval: refetch,
  });
}

function RecordsTab({ tid, id, isAdmin }: { tid: string; id: string; isAdmin: boolean }) {
  const qc = useQueryClient();
  const [status, setStatus] = useState("");
  const [phone, setPhone] = useState("");
  const q = usePaged<Rec>(["dialer", tid, "records", id, status, phone], (cur) => `${base(tid)}/campaigns/${id}/records?limit=100${status ? `&status=${status}` : ""}${phone ? `&phone=${encodeURIComponent(phone)}` : ""}${cur ? `&cursor=${encodeURIComponent(cur)}` : ""}`, 10_000);
  const cancel = useMutation({
    mutationFn: (r: Rec) => svc("dialer", `${base(tid)}/campaigns/${id}/records/${r.id}/cancel`, { method: "POST", body: {} }),
    onSuccess: () => { toast.success("This number won't be called again"); qc.invalidateQueries({ queryKey: ["dialer", tid] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const rows = q.data?.pages.flatMap((p) => p.items ?? []) ?? [];
  const fieldKeys = useMemo(() => [...new Set(rows.flatMap((r) => Object.keys(r.fields ?? {})))].slice(0, 2), [rows]);
  return (
    <TableCard
      loading={q.isLoading}
      toolbar={<>
        <div className="w-44"><Select value={status || "all"} onValueChange={(v) => setStatus(v === "all" ? "" : v)} options={[{ value: "all", label: "Every status" }, ...["pending", "dialing", "done", "blocked", "cancelled"].map((s) => ({ value: s, label: s[0]!.toUpperCase() + s.slice(1) }))]} /></div>
        <Input className="w-56" placeholder="Find a number" value={phone} onChange={(e) => setPhone(e.target.value.trim())} />
      </>}
      empty={q.error ? <EmptyState title="Numbers could not be loaded" description={errorText(q.error)} /> : rows.length === 0 ? <EmptyState icon={<Upload />} title={status || phone ? "No numbers match" : "No numbers yet"} description={status || phone ? undefined : "Import a CSV in the Imports tab."} /> : null}
    >
      <div className="overflow-x-auto scroll-thin">
        <Table>
          <thead><tr><Th>Number</Th>{fieldKeys.map((f) => <Th key={f}>{f.replace(/_/g, " ")}</Th>)}<Th>Status</Th><Th className="text-right">Attempts</Th><Th>Last outcome</Th><Th>Next</Th>{isAdmin && <Th />}</tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <Td className="font-mono tabular">{r.phone}</Td>
                {fieldKeys.map((f) => <Td key={f} className="max-w-[180px] truncate">{String(r.fields?.[f] ?? "")}</Td>)}
                <Td><Badge tone={r.status === "done" ? "success" : r.status === "blocked" ? "danger" : r.status === "dialing" ? "primary" : r.status === "cancelled" ? "neutral" : "warning"}>{r.status}</Badge>{r.block_reason && <div className="mt-0.5 text-[11.5px] text-muted-fg">{REASON[r.block_reason] ?? r.block_reason}</div>}</Td>
                <Td className="text-right tabular">{r.attempts}</Td>
                <Td>{r.last_outcome ? OUTCOME[r.last_outcome] ?? r.last_outcome : "–"}</Td>
                <Td className="text-muted-fg">{r.callback_at ? `Callback ${dateTime(r.callback_at)}` : r.status === "pending" && r.next_attempt_at ? dateTime(r.next_attempt_at) : "–"}</Td>
                {isAdmin && <Td className="text-right">{(r.status === "pending" || r.status === "blocked") && <Button size="sm" variant="ghost" onClick={() => cancel.mutate(r)}><X className="h-3.5 w-3.5" />Stop</Button>}</Td>}
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
      {q.hasNextPage && <div className="flex justify-center border-t border-border p-3"><Button variant="ghost" loading={q.isFetchingNextPage} onClick={() => q.fetchNextPage()}>Load more</Button></div>}
    </TableCard>
  );
}

function ResultCsv({tid,campaign}:{tid:string;campaign:Campaign}){
  const download=useMutation({
    mutationFn:async()=>{
      const quote=(v:unknown)=>{
        const s=String(v??"");
        return '"'+(/^\s*[=+@-]/.test(s)?"'":"")+s.replace(/"/g,'""')+'"';
      };
      const columns:Array<keyof Attempt>=["created_at","phone","attempt_no","outcome","agent_extension","talk_seconds","disposition","disposition_note","block_reason","amd_result","ai_outcome","crm_status"];
      const parts=["\uFEFF"+columns.join(",")+"\r\n"];
      let cursor="";
      const seen=new Set<string>();
      do{
        if(seen.has(cursor))throw new Error("Repeated cursor");
        seen.add(cursor);
        const page:Page<Attempt>=await svc("dialer",base(tid)+"/campaigns/"+campaign.id+"/attempts?limit=200"+(cursor?"&cursor="+encodeURIComponent(cursor):""));
        for(const row of page.items??[])parts.push(columns.map(k=>quote(row[k])).join(",")+"\r\n");
        cursor=page.next_cursor??"";
      }while(cursor);
      if(parts.length===1){toast.info("No attempts to export.");return;}
      const a=document.createElement("a");
      a.href=URL.createObjectURL(new Blob(parts,{type:"text/csv;charset=utf-8"}));
      a.download=campaign.name+"-attempts.csv";
      a.click();
      setTimeout(()=>URL.revokeObjectURL(a.href),10000);
    },
    onError:()=>toast.error("Unable to export attempts. Please retry."),
  });
  return <Button size="sm" variant="secondary" loading={download.isPending} onClick={()=>download.mutate()}>Export attempts CSV</Button>;
}

function AttemptsTab({ tid, c }: { tid: string; c: Campaign }) {
  const q = usePaged<Attempt>(["dialer", tid, "attempts", c.id], (cur) => `${base(tid)}/campaigns/${c.id}/attempts?limit=100${cur ? `&cursor=${encodeURIComponent(cur)}` : ""}`, 10_000);
  const label = (code?: string) => c.dispositions?.find((d) => d.code === code)?.label ?? code;
  const rows = q.data?.pages.flatMap((p) => p.items ?? []) ?? [];
  return (
    <TableCard loading={q.isLoading} toolbar={<ResultCsv tid={tid} campaign={c} />} empty={q.error ? <EmptyState title="Attempts could not be loaded" description={errorText(q.error)} /> : rows.length === 0 ? <EmptyState title="No calls yet" description="Attempts show here once the campaign dials." /> : null}>
      <div className="overflow-x-auto scroll-thin">
        <Table>
          <thead><tr><Th>When</Th><Th>Number</Th><Th className="text-right">#</Th><Th>Outcome</Th><Th>Agent</Th><Th className="text-right">Talk</Th><Th>Disposition</Th>{c.results_to_crm && <Th>CRM</Th>}</tr></thead>
          <tbody>
            {rows.map((a) => (
              <tr key={a.id}>
                <Td className="whitespace-nowrap text-muted-fg">{dateTime(a.created_at)}</Td>
                <Td className="font-mono tabular">{a.phone}</Td>
                <Td className="text-right tabular">{a.attempt_no}</Td>
                <Td>{a.outcome ? <span className={cn(a.abandoned && "text-danger")}>{OUTCOME[a.outcome] ?? a.outcome}</span> : <span className="text-muted-fg">In progress</span>}{a.block_reason && <div className="text-[11.5px] text-muted-fg">{REASON[a.block_reason] ?? a.block_reason}</div>}</Td>
                <Td>{a.ai_outcome ? <span title={a.ai_summary}><Badge tone="info">AI</Badge>{a.agent_extension ? ` then ${a.agent_extension}` : ""}<div className="text-[11.5px] text-muted-fg">{AI_OUTCOME[a.ai_outcome] ?? a.ai_outcome}</div></span> : a.agent_extension ?? "–"}</Td>
                <Td className="text-right tabular">{a.talk_seconds ? `${Math.floor(a.talk_seconds / 60)}:${String(a.talk_seconds % 60).padStart(2, "0")}` : "–"}</Td>
                <Td>{a.disposition ? label(a.disposition) : "–"}{a.disposition_note && <div className="max-w-xs truncate text-[11.5px] text-muted-fg">{a.disposition_note}</div>}</Td>
                {c.results_to_crm && <Td>{a.crm_status ? <Badge tone={CRM[a.crm_status]?.tone ?? "neutral"}>{CRM[a.crm_status]?.label ?? a.crm_status}</Badge> : "–"}{a.crm_ref && <div className="font-mono text-[11.5px] text-muted-fg">{a.crm_ref}</div>}</Td>}
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
      {q.hasNextPage && <div className="flex justify-center border-t border-border p-3"><Button variant="ghost" loading={q.isFetchingNextPage} onClick={() => q.fetchNextPage()}>Load more</Button></div>}
    </TableCard>
  );
}

function ListsTab({ tid, c, isAdmin }: { tid: string; c: Campaign; isAdmin: boolean }) {
  const qc = useQueryClient();
  const lists = useQuery({ queryKey: ["dialer", tid, "lists", c.id], queryFn: () => svc<{ items: List[] | null }>("dialer", `${base(tid)}/campaigns/${c.id}/lists`) });
  const file = useRef<HTMLInputElement>(null);
  const [result, setResult] = useState<{ added: number; duplicates: number; do_not_call?:number; rejected_count?:number; rejected: Array<{ row: number; reason: string }> } | null>(null);
  const upload = useMutation({
    mutationFn: async (f: File) => {
      if (f.size > 10 * 1024 * 1024) throw new Error("Choose a CSV smaller than 10 MB.");
      const { records, error, missingPhones } = csvToRecords(parseCsv(await f.text()));
      if (error) throw new Error(error);
      if (missingPhones) toast.warning(`${missingPhones} rows without a phone number were left out.`);
      if (records.length > 50_000) throw new Error("Split the file: at most 50,000 rows per import.");
      return svc<{ added: number; duplicates: number; do_not_call?:number; rejected_count?:number; rejected: Array<{ row: number; reason: string }> }>("dialer", `${base(tid)}/campaigns/${c.id}/lists`, { method: "POST", body: { name: f.name.replace(/\.csv$/i, "").slice(0,100)||"CSV import", records } });
    },
    onSuccess: (r) => { setResult({ ...r, rejected: r.rejected ?? [] }); toast.success(`${r.added.toLocaleString()} numbers added`); qc.invalidateQueries({ queryKey: ["dialer", tid] }); },
    onError: (e) => toast.error(e instanceof ApiError ? errorText(e) : (e as Error).message),
  });
  const onFile = (e: ChangeEvent<HTMLInputElement>) => { const f = e.target.files?.[0]; if (f) upload.mutate(f); e.target.value = ""; };
  const items = lists.data?.items ?? [];
  const closed = c.status === "completed" || c.status === "archived";
  return (
    <div className="space-y-4">
      {isAdmin && !closed && (!publicPilot||c.status!=="running") && (
        <Card className="flex flex-wrap items-center gap-4 p-5">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary/10 text-primary"><Upload className="h-5 w-5" /></div>
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-semibold">{publicPilot?"Import VM test contacts only":"Import numbers from a CSV file"}</div>
            <p className="text-[12.5px] text-muted-fg">Needs a <code className="font-mono">phone</code> column. <code className="font-mono">timezone</code>, <code className="font-mono">external_ref</code>, <code className="font-mono">priority</code> and <code className="font-mono">consent_autodialer</code>-style columns are read; every other column is shown to the agent. Numbers without a country code use {c.default_country || "the campaign's country"}.</p>
          </div>
          <input ref={file} type="file" accept=".csv,text/csv" className="hidden" onChange={onFile} />
          <Button loading={upload.isPending} onClick={() => file.current?.click()}><Upload className="h-4 w-4" />Choose CSV</Button>
        </Card>
      )}
      {result && (
        <Card className="p-5 text-[13px]">
          <div className="flex items-center gap-2 font-medium"><CheckCircle2 className="h-4 w-4 text-success" />{result.added.toLocaleString()} added, {result.duplicates.toLocaleString()} already in the campaign, {(result.do_not_call??0).toLocaleString()} do-not-call, {(result.rejected_count??result.rejected.length).toLocaleString()} rejected</div>
          {result.rejected.length > 0 && <ul className="mt-2 max-h-40 space-y-0.5 overflow-y-auto text-[12.5px] text-muted-fg">{result.rejected.slice(0, 100).map((r) => <li key={r.row}>Row {r.row}: {REJECT[r.reason] ?? r.reason.replace(/_/g, " ")}</li>)}</ul>}
        </Card>
      )}
      <TableCard loading={lists.isLoading} empty={items.length === 0 ? <EmptyState title="Nothing imported yet" /> : null}>
        <Table>
          <thead><tr><Th>List</Th><Th>Source</Th><Th className="text-right">Added</Th><Th className="text-right">Excluded or rejected</Th><Th>Imported</Th></tr></thead>
          <tbody>{items.map((l) => <tr key={l.id}><Td className="font-medium">{l.name}</Td><Td>{l.source.toUpperCase()}</Td><Td className="text-right tabular">{l.added.toLocaleString()}</Td><Td className="text-right tabular">{l.rejected.toLocaleString()}</Td><Td className="text-muted-fg">{dateTime(l.created_at)}</Td></tr>)}</tbody>
        </Table>
      </TableCard>
    </div>
  );
}

function CheckTab({ tid, id }: { tid: string; id: string }) {
  const [phone, setPhone] = useState("");
  const check = useMutation({ mutationFn: (p: string) => svc<{ phone: string; decision: Decision; pack_id?: string; pack_status?: string }>("dialer", `${base(tid)}/campaigns/${id}/check?phone=${encodeURIComponent(p)}`) });
  const d = check.data;
  return (
    <Card className="p-5">
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e: FormEvent) => { e.preventDefault(); if (phone.trim()) check.mutate(phone.trim()); }}>
        <div className="w-72"><Field label="Phone number" htmlFor="chk-phone" hint="Checks do-not-call lists, consent, calling hours and attempt limits for this campaign, right now."><Input id="chk-phone" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+971501234567" /></Field></div>
        <Button type="submit" loading={check.isPending}><ShieldCheck className="h-4 w-4" />Check</Button>
      </form>
      {check.error && <p className="mt-4 text-[13px] text-danger">{errorText(check.error)}</p>}
      {d && (
        <div className={cn("mt-5 flex items-start gap-3 rounded-lg border p-4", d.decision.ok ? "border-success/30 bg-success/5" : "border-danger/30 bg-danger/5")}>
          {d.decision.ok ? <CheckCircle2 className="h-5 w-5 shrink-0 text-success" /> : <Ban className="h-5 w-5 shrink-0 text-danger" />}
          <div className="text-[13px]">
            <div className="font-semibold">{d.decision.ok ? `${d.phone} can be called now` : `${d.phone} can't be called now`}</div>
            {!d.decision.ok && <div>{REASON[d.decision.reason ?? ""] ?? d.decision.reason}{d.decision.retry_at && !d.decision.retry_at.startsWith("0001") ? `. Next possible: ${dateTime(d.decision.retry_at)}` : d.decision.retry_at ? ". Never, under these rules." : ""}</div>}
            {d.pack_id && <div className="mt-1 text-[12px] text-muted-fg">Rules: {d.pack_id}{d.pack_status === "draft" ? " (built-in draft, not yet reviewed by your compliance team)" : ""}</div>}
          </div>
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- do not call

function DncTab({ tid, isAdmin }: { tid: string; isAdmin: boolean }) {
  const qc = useQueryClient();
  const [phone, setPhone] = useState("");
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<{ list: string; phone: string } | null>(null);
  const q = usePaged<{ list: string; phone: string; source: string; reason?: string; expires_at?: string; added_by?: string; created_at: string }>(
    ["dialer", tid, "dnc", phone], (cur) => `${base(tid)}/dnc?limit=100${phone ? `&phone=${encodeURIComponent(phone)}` : ""}${cur ? `&cursor=${encodeURIComponent(cur)}` : ""}`);
  const remove = useMutation({
    mutationFn: (e: { list: string; phone: string }) => svc("dialer", `${base(tid)}/dnc/${encodeURIComponent(e.list)}/${encodeURIComponent(e.phone)}`, { method: "DELETE" }),
    onSuccess: () => { setRemoving(null); toast.success("Removed from the list"); qc.invalidateQueries({ queryKey: ["dialer", tid, "dnc"] }); void qc.invalidateQueries({ queryKey: ["dialer", tid, "dnc-count"] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const rows = q.data?.pages.flatMap((p) => p.items ?? []) ?? [];
  return (
    <>
      <TableCard
        loading={q.isLoading}
        toolbar={<><Input className="w-64" placeholder="Find a number" value={phone} onChange={(e) => setPhone(e.target.value.trim())} /><div className="flex-1" /><Button variant="secondary" onClick={() => setAdding(true)}><Plus className="h-4 w-4" />Add numbers</Button></>}
        empty={q.error ? <EmptyState title="The list could not be loaded" description={errorText(q.error)} /> : rows.length === 0 ? <EmptyState icon={<Ban />} title={phone ? "Not on any list" : "No numbers on do-not-call lists"} description={phone ? undefined : "Numbers are added when an agent marks a call \"Do not call\", or here."} /> : null}
      >
        <Table>
          <thead><tr><Th>Number</Th><Th>List</Th><Th>Source</Th><Th>Reason</Th><Th>Added</Th><Th>Expires</Th>{isAdmin && <Th />}</tr></thead>
          <tbody>
            {rows.map((e) => (
              <tr key={e.list + e.phone}>
                <Td className="font-mono tabular">{e.phone}</Td><Td>{e.list}</Td><Td>{e.source.replace(/_/g, " ")}</Td><Td className="max-w-xs truncate">{e.reason ?? "–"}</Td>
                <Td className="text-muted-fg">{relative(e.created_at)}{e.added_by ? ` by ${e.added_by}` : ""}</Td><Td className="text-muted-fg">{e.expires_at ? dateTime(e.expires_at) : "Never"}</Td>
                {isAdmin && <Td className="text-right"><Button size="iconSm" variant="ghost" aria-label={`Remove ${e.phone}`} onClick={() => setRemoving(e)}><Trash2 className="h-4 w-4" /></Button></Td>}
              </tr>
            ))}
          </tbody>
        </Table>
        {q.hasNextPage && <div className="flex justify-center border-t border-border p-3"><Button variant="ghost" loading={q.isFetchingNextPage} onClick={() => q.fetchNextPage()}>Load more</Button></div>}
      </TableCard>
      {removing && <ConfirmDelete open title={`Remove ${removing.phone} from ${removing.list}?`}
        description="Campaigns may call this number again if no other exclusion applies."
        busy={remove.isPending} onCancel={() => setRemoving(null)} onConfirm={() => remove.mutate(removing)} />}
      {adding && <AddDncDialog tid={tid} onClose={() => setAdding(false)} />}
    </>
  );
}

function AddDncDialog({ tid, onClose }: { tid: string; onClose: () => void }) {
  const qc = useQueryClient();
  const [text, setText] = useState("");
  const [reason, setReason] = useState("");
  const [country, setCountry] = useState("SA");
  const add = useMutation({
    mutationFn: () => svc<{ added: number; updated: number; rejected: Array<{ row: number; reason: string }> }>("dialer", `${base(tid)}/dnc`, {
      method: "POST",
      body: { default_country: country, entries: text.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean).map((phone) => ({ phone, list: "internal", source: "customer_request", reason: reason || undefined })) },
    }),
    onSuccess: (r) => {
      if (!r.added && !r.updated) { toast.error("No numbers were accepted. Check the country and phone numbers."); return; }
      toast.success(`${r.added + r.updated} numbers on the internal list${r.rejected?.length ? `, ${r.rejected.length} rejected` : ""}`);
      qc.invalidateQueries({ queryKey: ["dialer", tid, "dnc"] }); void qc.invalidateQueries({ queryKey: ["dialer", tid, "dnc-count"] });
      onClose();
    },
    onError: (e) => toast.error(errorText(e)),
  });
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title="Add to the do-not-call list" description="These numbers are never dialled by any campaign."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={add.isPending} disabled={!text.trim() || !/^[A-Z]{2}$/.test(country) || add.isPending} onClick={() => add.mutate()}>Add</Button></>}>
      <div className="space-y-3">
        <Field label="Numbers" htmlFor="dnc-n" hint="One per line, or separated by commas."><Textarea id="dnc-n" rows={5} value={text} onChange={(e) => setText(e.target.value)} placeholder={"+966501234567\n0501234568"} /></Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Country for local numbers" htmlFor="dnc-c"><Input id="dnc-c" value={country} maxLength={2} onChange={(e) => setCountry(e.target.value.toUpperCase())} /></Field>
          <Field label="Reason" htmlFor="dnc-r"><Input id="dnc-r" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Customer asked" /></Field>
        </div>
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------- create / edit

const RETRY_KEYS: Array<[string, string]> = [["no_answer", "No answer"], ["busy", "Busy"], ["machine", "Answering machine"], ["abandoned", "Abandoned"], ["failed", "Failed"]];

function CampaignDialog({ tid, campaign, onClose }: { tid: string; campaign?: Campaign; onClose: (c?: Campaign) => void }) {
  const qc = useQueryClient();
  const queues = useQueues(tid);
  const running = campaign?.status === "running";
  const [f, setF] = useState(() => ({
    name: campaign?.name ?? "", description: campaign?.description ?? "", mode: campaign?.mode ?? ("progressive" as Mode), queue_id: campaign?.queue_id ?? (publicPilot?pilotQueue:""),
    caller_id_number: campaign?.caller_id_number ?? (publicPilot?pilotDid:""), caller_id_name: campaign?.caller_id_name ?? "", default_country: campaign?.default_country ?? (publicPilot?"ZZ":"SA"),
    priority: String(campaign?.priority ?? 0), ring_timeout_seconds: String(campaign?.ring_timeout_seconds ?? 25), max_attempts: String(campaign?.max_attempts ?? (publicPilot?1:5)),
    amd: campaign?.amd?.enabled ?? false, ai_voice: campaign?.ai_voice ?? false, abandon_prompt: campaign?.abandon_prompt ?? "",
    lines_per_agent: String(campaign?.pacing?.lines_per_agent ?? 1.5), target_abandon_pct: campaign?.pacing?.target_abandon_pct != null ? String(campaign.pacing.target_abandon_pct) : "",
    max_lines: campaign?.pacing?.max_lines ? String(campaign.pacing.max_lines) : publicPilot?"1":"", preview_seconds: String(campaign?.preview_seconds ?? 30), preview_auto_dial: campaign?.preview_auto_dial ?? false,
    start: campaign?.start_at ? new Date(Date.parse(campaign.start_at)-new Date(campaign.start_at).getTimezoneOffset()*60000).toISOString().slice(0,16) : "",
    track:campaign?.results_to_crm??false, best:campaign?.best_time?.enabled??false,
    brief:campaign?.ai?.brief??"", aiLines:String(campaign?.ai?.max_concurrent??5),
    dnc_lists: (campaign?.dnc_lists ?? []).join(", "),
  }));
  const [retry, setRetry] = useState<Record<string, { after: string; max: string }>>(() => Object.fromEntries(RETRY_KEYS.map(([k]) => [k, { after: String(campaign?.retry?.[k]?.after_minutes ?? ""), max: String(campaign?.retry?.[k]?.max ?? "") }])));
  const [dispositions, setDispositions] = useState<Disposition[]>(campaign?.dispositions ?? []);
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((s) => ({ ...s, [k]: v }));
  const num = (v: string) => (v.trim() === "" ? undefined : Number(v));

  const save = useMutation({
    mutationFn: () => {
      const body: Record<string, unknown> = {
        name: f.name, description: f.description, mode: f.mode, queue_id: f.queue_id || undefined,
        queue_number: queues.data?.items.find((q) => q.id === f.queue_id)?.number ?? undefined,
        caller_id_number: f.caller_id_number || undefined, caller_id_name: f.caller_id_name, default_country: f.default_country || undefined,
        priority: num(f.priority), ring_timeout_seconds: num(f.ring_timeout_seconds), max_attempts: num(f.max_attempts),
        amd: { ...campaign?.amd,enabled: f.amd }, ai_voice: f.ai_voice, abandon_prompt: f.abandon_prompt,
        pacing: { ...campaign?.pacing,lines_per_agent: f.mode === "power" ? num(f.lines_per_agent) : undefined, target_abandon_pct: f.mode === "predictive" ? num(f.target_abandon_pct) : undefined, max_lines: num(f.max_lines) },
        preview_seconds: f.mode === "preview" ? num(f.preview_seconds) : undefined, preview_auto_dial: f.mode === "preview" ? f.preview_auto_dial : undefined,
        dnc_lists: f.dnc_lists.split(",").map((s) => s.trim()).filter(Boolean),
        retry: { ...Object.fromEntries(Object.entries(campaign?.retry??{}).filter(([k])=>!(k in retry))), ...Object.fromEntries(Object.entries(retry).filter(([, r]) => r.after !== "" || r.max !== "").map(([k, r]) => [k, { after_minutes: num(r.after), max: num(r.max) }]))},
      };
      if (dispositions.length || campaign) body.dispositions = dispositions;
      if(!publicPilot){
        body.results_to_crm=f.track;
        body.best_time={...campaign?.best_time,enabled:f.best};
        if(f.mode==="ai_agent")body.ai={...campaign?.ai,max_concurrent:Number(f.aiLines),brief:f.brief};
        if(!f.queue_id&&f.mode==="ai_agent"){body.queue_id="";body.queue_number="";}
        if(!f.start)body.start_at=null;
        else if(campaign?.start_at&&Date.parse(f.start)===Math.floor(Date.parse(campaign.start_at)/60000)*60000)delete body.start_at;
        else if(Date.parse(f.start)>Date.now())body.start_at=new Date(f.start).toISOString();
        else throw new ApiError(422,"invalid_schedule","Choose a future time or clear the date.");
      }
      if(publicPilot)body.queue_number="8099";
      if (running) { delete body.mode; delete body.queue_id; delete body.queue_number; }
      return campaign
        ? svc<Campaign>("dialer", `${base(tid)}/campaigns/${campaign.id}`, { method: "PATCH", body })
        : svc<Campaign>("dialer", `${base(tid)}/campaigns`, { method: "POST", body });
    },
    onSuccess: (c) => { toast.success(campaign ? "Campaign saved" : "Campaign created. Import numbers next."); qc.invalidateQueries({ queryKey: ["dialer", tid] }); onClose(c); },
  });
  const SHOWN = ["name", "queue", "queue_id", "queue_number", "priority", "caller_id_number", "default_country", "pacing.lines_per_agent", "dispositions"];
  const err = (k: string) => fe(save.error, k) ?? (k === "queue_id" ? fe(save.error, "queue") ?? fe(save.error, "queue_number") : undefined);
  const other = save.error instanceof ApiError ? save.error.errors.filter((e) => !SHOWN.includes(e.field)).map((e) => `${e.field.replace(/_/g, " ")}: ${e.message}`) : [];
  const general = save.error && !(save.error instanceof ApiError && save.error.errors.length) ? errorText(save.error) : other.length ? other.join(". ") : null;
  const queueOpts = (queues.data?.items ?? []).filter((q) => q.enabled!==false && (!q.channels || q.channels.includes("voice"))).filter((q) => q.number&&(!publicPilot||q.id===pilotQueue)).map((q) => ({ value: q.id, label: `${q.display_name || q.name} (${q.number})` }));

  return (
    <Dialog open wide onOpenChange={(v) => !v && onClose()} title={campaign ? `Edit ${title(campaign.name)}` : "New campaign"}
      description={campaign ? undefined : "It starts as a draft. Import numbers, then start it when agents are ready."}
      footer={<><Button variant="secondary" onClick={() => onClose()}>Cancel</Button><Button type="submit" form="cmp-form" loading={save.isPending}>{campaign ? "Save" : "Create"}</Button></>}>
      <form id="cmp-form" className="max-h-[62vh] space-y-5 overflow-y-auto pr-1" onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate(); }}>
        {general && <p className="rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[13px] text-danger">{general}</p>}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name *" htmlFor="cmp-name" error={err("name")} hint="Lower-case letters, digits and _; spaces become _."><Input id="cmp-name" className="font-mono" value={f.name} onChange={(e) => set("name", slug(e.target.value))} placeholder="gold_renewals_dec" /></Field>
          <Field label="Queue that takes answered calls" htmlFor="cmp-q" error={err("queue_id")} hint={running ? "Can't change while running." : "Only queues with a number (80xx) can take dialer calls."}>
            <Select id="cmp-q" value={f.queue_id||(f.mode==="ai_agent"?"none":"")} onValueChange={(v) => set("queue_id", v==="none"?"":v)} options={f.mode==="ai_agent"?[{value:"none",label:"Agent default handover"},...queueOpts]:queueOpts} placeholder={queues.isLoading ? "Loading…" : "Choose a queue"} />
          </Field>
          <div className="sm:col-span-2"><Field label="Description" htmlFor="cmp-desc"><Input id="cmp-desc" value={f.description} onChange={(e) => set("description", e.target.value)} /></Field></div>
        </div>

        <section className="border-t border-border pt-4">
          <h3 className="mb-3 text-[12px] font-semibold uppercase tracking-wide text-muted-fg">Dialing</h3>
          <div className="grid gap-2 sm:grid-cols-4" role="radiogroup" aria-label="Dialing mode">
            {(f.mode === "ai_agent" ? [...PEOPLE_MODES, "ai_agent" as Mode] : PEOPLE_MODES).map((m) => (
              <button key={m} type="button" role="radio" aria-checked={f.mode === m} disabled={running||(publicPilot&&m!=="progressive")||(campaign?.mode==="ai_agent"&&m!=="ai_agent")} onClick={() => set("mode", m)}
                className={cn("rounded-lg border p-3 text-left transition-colors disabled:opacity-60", f.mode === m ? "border-primary bg-primary/5 ring-1 ring-primary/30" : "border-border hover:bg-muted/50")}>
                <div className="text-[13px] font-semibold">{MODE[m].label}</div>
                <div className="mt-0.5 text-[11.5px] leading-snug text-muted-fg">{MODE[m].help}</div>
              </button>
            ))}
          </div>
          <div className="mt-3 grid gap-3 sm:grid-cols-3">
            {f.mode === "preview" && <>
              <Field label="Preview time (seconds)" htmlFor="cmp-pv"><Input id="cmp-pv" type="number" value={f.preview_seconds} onChange={(e) => set("preview_seconds", e.target.value)} /></Field>
              <label className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2.5 sm:col-span-2"><span className="text-[13px]">Dial automatically when preview time runs out</span><Switch checked={f.preview_auto_dial} onCheckedChange={(v) => set("preview_auto_dial", v)} /></label>
            </>}
            {f.mode === "power" && <Field label="Lines per agent" htmlFor="cmp-lpa" error={err("pacing.lines_per_agent")}><Input id="cmp-lpa" type="number" step="0.1" value={f.lines_per_agent} onChange={(e) => set("lines_per_agent", e.target.value)} /></Field>}
            {f.mode === "predictive" && <Field label="Target abandon rate (%)" htmlFor="cmp-tab" hint="Default: 75% of the country's limit."><Input id="cmp-tab" type="number" step="0.1" value={f.target_abandon_pct} onChange={(e) => set("target_abandon_pct", e.target.value)} /></Field>}
            {f.mode !== "preview" && <Field label="Most calls at once" htmlFor="cmp-ml" hint={publicPilot?"One line for this pilot.":"Empty defaults to 10 per agent."}><Input id="cmp-ml" readOnly={publicPilot} type="number" value={f.max_lines} onChange={(e) => set("max_lines", e.target.value)} /></Field>}
            <Field label="Ring for (seconds)" htmlFor="cmp-ring" hint="Kept within the country's limits."><Input id="cmp-ring" type="number" value={f.ring_timeout_seconds} onChange={(e) => set("ring_timeout_seconds", e.target.value)} /></Field>
            <Field label="Priority (0-9)" htmlFor="cmp-pri" error={err("priority")}><Input id="cmp-pri" type="number" min={0} max={9} value={f.priority} onChange={(e) => set("priority", e.target.value)} /></Field>
          </div>
        </section>

        <section className="border-t border-border pt-4">
          <h3 className="mb-3 text-[12px] font-semibold uppercase tracking-wide text-muted-fg">Caller ID and compliance</h3>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Caller ID number" htmlFor="cmp-cid" error={err("caller_id_number")}><Input id="cmp-cid" readOnly={publicPilot} value={f.caller_id_number} onChange={(e) => set("caller_id_number", e.target.value)} placeholder="+97142000000" /></Field>
            <Field label="Caller ID name" htmlFor="cmp-cidn"><Input id="cmp-cidn" value={f.caller_id_name} onChange={(e) => set("caller_id_name", e.target.value)} /></Field>
            <Field label="Country of the numbers" htmlFor="cmp-cc" error={err("default_country")} hint={publicPilot?"ZZ is the private test range.":"Its rules apply."}><Input id="cmp-cc" readOnly={publicPilot} maxLength={2} value={f.default_country} onChange={(e) => set("default_country", e.target.value.toUpperCase())} /></Field>
            <Field label="Abandon message (prompt id)" htmlFor="cmp-ap" hint="Played when no agent is free in time."><Input id="cmp-ap" value={f.abandon_prompt} onChange={(e) => set("abandon_prompt", e.target.value)} /></Field>
            <Field label="Also check these do-not-call lists" htmlFor="cmp-dnc" hint="Besides internal, e.g. tps, national."><Input id="cmp-dnc" value={f.dnc_lists} onChange={(e) => set("dnc_lists", e.target.value)} /></Field>
            <Field label="Most attempts per number" htmlFor="cmp-ma"><Input id="cmp-ma" readOnly={publicPilot} type="number" value={f.max_attempts} onChange={(e) => set("max_attempts", e.target.value)} /></Field>
            <label className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2.5"><span className="text-[13px]">Detect answering machines</span><Switch disabled={publicPilot} checked={f.amd} onCheckedChange={(v) => set("amd", v)} /></label>
            <label className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2.5 sm:col-span-2"><span className="text-[13px]">{publicPilot?"Live AI voice is off":"An AI voice talks to the customer"} <span className="text-muted-fg">(some countries need consent and disclosure)</span></span><Switch disabled={publicPilot} checked={f.ai_voice} onCheckedChange={(v) => set("ai_voice", v)} /></label>
          </div>
        </section>

        <section className="border-t border-border pt-4">
          {!publicPilot&&<div className="mb-4 grid gap-3 sm:grid-cols-2">
          <Field label="Scheduled start" htmlFor="cmp-start" hint="Local time. Clear for immediate dialing on start."><Input id="cmp-start" type="datetime-local" value={f.start} onChange={e=>set("start",e.target.value)}/></Field>
          <div className="space-y-2 text-sm"><label className="flex items-center justify-between">Best time to call<Switch checked={f.best} onCheckedChange={v=>set("best",v)}/></label><label className="flex items-center justify-between">Send results to CRM<Switch checked={f.track} onCheckedChange={v=>set("track",v)}/></label></div>
          {f.mode==="ai_agent"&&<><Field label="AI briefing" htmlFor="cmp-brief"><Textarea id="cmp-brief" maxLength={2000} value={f.brief} onChange={e=>set("brief",e.target.value)}/></Field>
          <Field label="Concurrent AI calls" htmlFor="cmp-ai-lines"><Input type="number" id="cmp-ai-lines" min={1} max={200} value={f.aiLines} onChange={e=>set("aiLines",e.target.value)}/></Field></>}
        </div>}
          <h3 className="mb-3 text-[12px] font-semibold uppercase tracking-wide text-muted-fg">Retries</h3>
          <div className="grid gap-x-4 gap-y-2 sm:grid-cols-[1fr_120px_100px]">
            <span className="text-[12px] text-muted-fg">After</span><span className="text-[12px] text-muted-fg">Wait (minutes)</span><span className="text-[12px] text-muted-fg">At most</span>
            {RETRY_KEYS.map(([k, label]) => (
              <div key={k} className="contents">
                <span className="self-center text-[13px]">{label}</span>
                <Input aria-label={`${label}: wait minutes`} type="number" value={retry[k]!.after} placeholder="Default" onChange={(e) => setRetry((r) => ({ ...r, [k]: { ...r[k]!, after: e.target.value } }))} />
                <Input aria-label={`${label}: at most`} type="number" value={retry[k]!.max} placeholder="–" onChange={(e) => setRetry((r) => ({ ...r, [k]: { ...r[k]!, max: e.target.value } }))} />
              </div>
            ))}
          </div>
        </section>

        <section className="border-t border-border pt-4">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="text-[12px] font-semibold uppercase tracking-wide text-muted-fg">Outcomes agents choose</h3>
            <Button type="button" size="sm" variant="ghost" onClick={() => setDispositions((d) => [...d, { code: "", label: "" }])}><Plus className="h-3.5 w-3.5" />Add</Button>
          </div>
          {dispositions.length === 0 ? <p className="text-[12.5px] text-muted-fg">The standard set: Success, Not interested, Call back, Do not call, Wrong number, No answer, Busy, Answering machine.</p> : (
            <div className="space-y-2">
              {dispositions.map((d, i) => (
                <div key={i} className="flex flex-wrap items-center gap-2 rounded-lg border border-border p-2">
                  <Input className="w-44" aria-label="Label" value={d.label} placeholder="Label" onChange={(e) => setDispositions((all) => all.map((x, j) => j === i ? { ...x, label: e.target.value, code: x.code || e.target.value.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 40) } : x))} />
                  <Input className="w-36 font-mono text-[12px]" aria-label="Code" value={d.code} placeholder="code" onChange={(e) => setDispositions((all) => all.map((x, j) => j === i ? { ...x, code: e.target.value } : x))} />
                  {(["final", "success", "callback", "dnc"] as const).map((flag) => (
                    <label key={flag} className="inline-flex items-center gap-1.5 text-[12px]"><input type="checkbox" checked={!!d[flag]} onChange={(e) => setDispositions((all) => all.map((x, j) => j === i ? { ...x, [flag]: e.target.checked } : x))} />{flag === "dnc" ? "Do not call" : flag === "final" ? "Done" : flag[0]!.toUpperCase() + flag.slice(1)}</label>
                  ))}
                  <button type="button" aria-label="Remove outcome" className="ml-auto rounded-md p-1 text-muted-fg hover:bg-muted hover:text-fg" onClick={() => setDispositions((all) => all.filter((_, j) => j !== i))}><X className="h-4 w-4" /></button>
                </div>
              ))}
            </div>
          )}
          {err("dispositions") && <p className="mt-1 text-[12px] text-danger">{err("dispositions")}</p>}
        </section>
      </form>
    </Dialog>
  );
}
