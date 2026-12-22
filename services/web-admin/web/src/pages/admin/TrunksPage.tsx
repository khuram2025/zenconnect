import { fromServer } from "@/i18n";
import {SipTrace} from "@/components/lines/SipTrace";
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  Activity, ArrowDown, ArrowUp, BadgeCheck, ChevronDown, ExternalLink, LayoutDashboard, SlidersHorizontal, Cable, Globe2, Hash, KeyRound, ListOrdered, MoreHorizontal, Pencil, Phone, PhoneIncoming, PhoneOutgoing,
  Plus, Search, ShieldAlert, ShieldCheck, Siren, Star, Trash2, Voicemail, Workflow, X,
} from "lucide-react";
import { COUNTRIES, defaultEmergencyNumbers, toE164, type Dialing } from "@server/lib/dialing";
import { api, ApiError, del, errorText, patch, post } from "@/lib/api";
import { rolesIn, tenantPath, useMe, useTenantId } from "@/lib/session";
import { Link, useSearchParams } from "react-router-dom";
import type { Extension, Page } from "@/lib/types";
import { svc, useServiceAvailable } from "@/lib/svc";
import { STATE, stateOf, type Trunk } from "@/lib/lines";
import { KIND_LABEL, PHONE_SIDE_LIMITS, templateById, type TrunkTemplate } from "@server/lib/trunk-templates";
import { LinesOverview } from "@/components/lines/LinesOverview";
import { AddConnectionDialog } from "@/components/lines/AddConnection";
import { ConnectionCard, MonitorBar, useTrunkMonitor } from "@/components/lines/TrunkMonitor";
import { TrunkHealthView } from "@/components/lines/TrunkHealth";
import { relative } from "@/lib/format";
import { cn } from "@/lib/cn";
import { ConfirmDelete, fe, Tabs } from "@/components/admin";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { EmptyState, PageHeader, Skeleton, Table, Td, Th } from "@/components/ui/misc";

// ---- shapes (server/src/routes/trunks.ts, ADR 0014); trunks in lib/lines.ts ----
type TargetType = "ring_group" | "extension" | "queue" | "ivr" | "voicemail";
interface Did {
  id: string; e164: string; trunk_id: string | null; trunk_name: string | null; target_type: TargetType; target_value: string;
  description: string | null; enabled: boolean; use_as_caller_id: boolean; created_at: string; updated_at: string;
}
interface DialingSettings extends Dialing {
  emergency_numbers: string[] | null; emergency_trunk_id: string | null; emergency_caller_id: string | null;
  updated_at: string | null; configured: boolean; default_emergency_numbers: string[];
}
interface AcdQueue { enabled?: boolean; id: string; name: string; display_name: string; number: string | null }
interface IvrFlow { id: string; name: string; published_version?: number | null }

const CODECS = [
  { id: "PCMA", label: "G.711 A-law", hint: "Most carriers outside North America" },
  { id: "PCMU", label: "G.711 µ-law", hint: "North America and Japan" },
  { id: "G722", label: "G.722", hint: "HD voice, if the carrier offers it" },
  { id: "G729", label: "G.729", hint: "Low bandwidth" },
  { id: "OPUS", label: "Opus", hint: "Wideband, rarely on carrier trunks" },
];
const CALLER_ID = [
  { value: "trunk_number", label: "This trunk's number" },
  { value: "extension", label: "The caller's own direct number" },
  { value: "passthrough", label: "Keep the call's own number (campaigns, forwarding)" },
];
const TARGET: Record<TargetType, { label: string; icon: typeof Phone }> = {
  extension: { label: "Extension", icon: Phone },
  ring_group: { label: "Ring group", icon: Phone },
  queue: { label: "Queue", icon: ListOrdered },
  ivr: { label: "IVR flow", icon: Workflow },
  voicemail: { label: "Voicemail", icon: Voicemail },
};

/** Numbers are shown in E.164 as stored; grouping digits is country-specific and easy to get wrong. */
const showNumber = (e164: string) => e164;

export function useDialing(tid: string) {
  return useQuery({ queryKey: ["dialing", tid], queryFn: () => api<DialingSettings>(`/tenants/${tid}/dialing`), staleTime: 60_000 });
}

/** A phone number input that accepts the local way of writing numbers and shows what will be saved. */
function NumberInput({ id, value, onChange, dialing, placeholder, autoFocus, invalid }: {
  id: string; value: string; onChange: (v: string) => void; dialing: Dialing | undefined; placeholder?: string; autoFocus?: boolean; invalid?: boolean;
}) {
  const r = value.trim() ? toE164(value, dialing) : null;
  return (
    <div className="space-y-1">
      <Input id={id} value={value} onChange={(e) => onChange(e.target.value)} className="font-mono" inputMode="tel" placeholder={placeholder} autoFocus={autoFocus} aria-invalid={invalid || (r ? !r.ok : undefined)} />
      {r && (r.ok
        ? r.e164 !== value.replace(/[\s()-]/g, "") && <p className="flex items-center gap-1 text-[12px] text-muted-fg"><BadgeCheck className="h-3.5 w-3.5 text-success" />Saved as <span className="font-mono text-fg">{r.e164}</span></p>
        : <p className="text-[12px] text-warning">{r.message}</p>)}
    </div>
  );
}

export function TrunksPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const isAdmin = rolesIn(me).has("tenant_admin");
  const [params,setParams]=useSearchParams();
  type Tab="trace"|"overview"|"trunks"|"numbers"|"dialing";
  const asked=params.get("tab");
  const tab:Tab=asked==="trace"&&isAdmin?"trace":asked==="trunks"||asked==="numbers"||asked==="dialing"?asked:"overview";
  function setTab(t:Tab){
    setParams(prev=>{
      const next=new URLSearchParams(prev);
      next.delete("health");
      next.delete("traceTrunk");next.delete("traceCall");
      if(t==="overview")next.delete("tab");
      else next.set("tab",t);
      return next;
    });
  }
  // Poll faster while a trunk is still connecting, so "Registering" turns into a result quickly.
  const trunks = useQuery({
    queryKey: ["trunks", tid], queryFn: () => api<Page<Trunk>>(`/tenants/${tid}/trunks`),
    refetchInterval: (q) => (q.state.data?.items.some((t) => t.enabled && ["registering", "pending"].includes(stateOf(t))) ? 4_000 : 15_000),
  });
  const dialing = useDialing(tid);
  const dids = useQuery({ queryKey: ["dids", tid], queryFn: () => api<Page<Did>>(`/tenants/${tid}/dids`) });
  const [editTrunk, setEditTrunk] = useState<{ trunk?: Trunk; template?: TrunkTemplate } | null>(null);
  const [adding, setAdding] = useState(false);
  const healthId=params.get("health");
  const setHealthId=(id:string|null)=>setParams(prev=>{
    const next=new URLSearchParams(prev);
    if(id)next.set("health",id);
    else next.delete("health");
    return next;
  });
  const [editDid, setEditDid] = useState<{ did?: Did } | null>(null);

  const list = trunks.data?.items ?? [];
  const healthOf = healthId ? list.find((t) => t.id === healthId) : undefined;
  const feed=useTrunkMonitor(tid);
  const up = list.filter(t => feed.read(t).working).length;
  const def = list.find((t) => t.is_default_outbound && t.enabled);

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <PageHeader
        title="Voice & chat"
        description="Carriers, links to other phone systems, gateways and messaging channels, with their live health. Then choose where each number rings."
        actions={isAdmin && !healthOf && (tab === "trunks" || tab === "overview"
          ? <Button onClick={() => setAdding(true)}><Plus className="h-4 w-4" />Add connection</Button>
          : tab === "numbers" ? <Button onClick={() => setEditDid({})} disabled={!list.length && !dids.data?.items.length}><Plus className="h-4 w-4" />Add number</Button> : null)}
      />

      {!healthOf && tab !== "overview" && tab !== "trace" && <div className="mb-6 grid gap-3 sm:grid-cols-3">
        <Summary icon={<Cable className="h-4 w-4" />} label="Operational trunks" value={trunks.isLoading || feed.error ? "–" : `${up} of ${list.filter((t) => t.enabled).length}`} />
        <Summary icon={<Hash className="h-4 w-4" />} label="Phone numbers" value={dids.isLoading ? "–" : String(dids.data?.items.length ?? 0)} />
        <Summary icon={<PhoneOutgoing className="h-4 w-4" />} label="Outgoing calls use" value={trunks.isLoading ? "–" : def?.name ?? "No default trunk"} muted={!def} />
      </div>}

      {!healthOf && dialing.data && !dialing.data.configured && tab !== "dialing" && (
        <div className="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-warning/30 bg-warning/5 px-4 py-3 text-[13px]">
          <Globe2 className="h-4 w-4 shrink-0 text-warning" />
          <span className="min-w-0 flex-1">Set your country so people can type local numbers (like 04 234 5678) and emergency calls go out the right way.</span>
          <Button size="sm" variant="secondary" onClick={() => setTab("dialing")}>Set up dialling</Button>
        </div>
      )}

      <Tabs<Tab> value={tab} onChange={setTab} tabs={[
        { id: "overview", label: <><LayoutDashboard className="h-3.5 w-3.5" />Overview</> },
        { id: "trunks", label: <><Cable className="h-3.5 w-3.5" />Trunks and links</> },
        ...(isAdmin?[{id:"trace" as const,label:<><Activity className="h-3.5 w-3.5"/>SIP logs</>}]:[]),
        { id: "numbers", label: <><PhoneIncoming className="h-3.5 w-3.5" />Numbers</> },
        { id: "dialing", label: <><Globe2 className="h-3.5 w-3.5" />Dialling and emergency</> },
      ]} />

      {!healthOf && (tab === "trunks" || tab === "numbers") && (
        <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-muted-fg">
          <SlidersHorizontal className="h-3.5 w-3.5" />
          <span>Which trunk each call uses, caller ID rewriting and call costs are set in Call rules:</span>
          {tab === "trunks" ? <>
            <Link className="font-medium text-primary hover:underline" to={tenantPath(tid, "call-rules?tab=outbound")}>Outbound rules</Link>
            <Link className="font-medium text-primary hover:underline" to={tenantPath(tid, "call-rules?tab=rates")}>Rates per trunk</Link>
          </> : <Link className="font-medium text-primary hover:underline" to={tenantPath(tid, "call-rules?tab=inbound")}>Inbound rules</Link>}
        </div>
      )}

      {healthId && !healthOf && !trunks.isPending && <p role="alert" className="mb-4 text-sm text-danger">Trunk details are unavailable. <button className="underline" onClick={()=>setHealthId(null)}>Back to list</button></p>}
      {healthOf ? (
        <TrunkHealthView key={healthOf.id} tid={tid} trunk={healthOf} isAdmin={isAdmin} onBack={() => setHealthId(null)} onEdit={() => setEditTrunk({ trunk: healthOf })} />
      ) : tab === "trace" && isAdmin ? (
        <SipTrace key={tid+"-"+params.get("traceCall")+"-"+params.get("traceTrunk")} tid={tid} trunks={list}/>
      ) : tab === "overview" ? (
        <LinesOverview tid={tid} trunks={trunks.data?.items} numbers={dids.data?.items.length} isAdmin={isAdmin}
          onAdd={() => setAdding(true)} onOpenTrunk={(t) => setHealthId(t.id)} />
      ) : tab === "trunks" ? (
        <>
          <TrunkList tid={tid} isAdmin={isAdmin} q={trunks} onEdit={(t) => setEditTrunk({ trunk: t })} onAdd={() => setAdding(true)} onHealth={(t) => setHealthId(t.id)} />
          {list.length > 1 && <FailoverCard tid={tid} isAdmin={isAdmin} trunks={list} />}
        </>
      ) : tab === "numbers" ? (
        <NumberList tid={tid} isAdmin={isAdmin} q={dids} trunks={list} onEdit={(d) => setEditDid({ did: d })} onAdd={() => setEditDid({})} />
      ) : (
        <DialingSettingsCard tid={tid} isAdmin={isAdmin} q={dialing} trunks={list} />
      )}

      {adding && <AddConnectionDialog tid={tid} countryCode={dialing.data?.country_code} onClose={() => setAdding(false)} onPick={(t) => { setAdding(false); setEditTrunk({ template: t }); }} />}
      {editTrunk && <TrunkDialog tid={tid} trunk={editTrunk.trunk} template={editTrunk.template} dialing={dialing.data} onClose={() => setEditTrunk(null)} />}
      {editDid && <DidDialog tid={tid} did={editDid.did} trunks={list} dialing={dialing.data} onClose={() => setEditDid(null)} />}
    </div>
  );
}

function Summary({ icon, label, value, muted }: { icon: ReactNode; label: string; value: string; muted?: boolean }) {
  return (
    <Card className="flex items-center gap-3 p-4">
      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">{icon}</div>
      <div className="min-w-0">
        <div className="text-[12px] text-muted-fg">{label}</div>
        <div className={cn("truncate text-[15px] font-semibold", muted && "font-medium text-muted-fg")}>{value}</div>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------------------------
// Trunks
// ---------------------------------------------------------------------------------------------

function TrunkList({ tid, isAdmin, q, onEdit, onAdd, onHealth }: {
  tid: string; isAdmin: boolean; q: ReturnType<typeof useQuery<Page<Trunk>>>; onEdit: (t: Trunk) => void; onAdd: () => void; onHealth: (t: Trunk) => void;
}) {
  const qc = useQueryClient();
  const feed=useTrunkMonitor(tid);
  const [deleting, setDeleting] = useState<Trunk | null>(null);
  const refresh = () => { qc.invalidateQueries({ queryKey: ["trunks", tid] }); qc.invalidateQueries({ queryKey: ["dids", tid] }); };
  const save = useMutation({
    mutationFn: ({ t, body }: { t: Trunk; body: Partial<Trunk> }) => patch<Trunk>(`/tenants/${tid}/trunks/${t.id}`, body),
    onSuccess: (r, { body }) => {
      toast.success("enabled" in body ? `${r.name} turned ${r.enabled ? "on" : "off"}` : `${r.name} is now the default for outgoing calls`);
      refresh();
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const remove = useMutation({
    mutationFn: (t: Trunk) => del(`/tenants/${tid}/trunks/${t.id}`),
    onSuccess: () => { toast.success("Trunk deleted"); setDeleting(null); refresh(); },
    onError: (e) => { setDeleting(null); toast.error(errorText(e)); },
  });

  if (q.isLoading) return <div className="grid gap-4 md:grid-cols-2">{[0, 1].map((i) => <Skeleton key={i} className="h-56" />)}</div>;
  if (q.error) return <Card><EmptyState title="Trunks could not be loaded" description={errorText(q.error)} /></Card>;
  const items = q.data?.items ?? [];
  if (!items.length) {
    return (
      <Card>
        <EmptyState
          icon={<Cable />}
          title="No carrier connected yet"
          description="Add the SIP trunk your carrier gave you: their server address, and either a username and password or the addresses they call from."
          action={isAdmin && <Button onClick={onAdd}><Plus className="h-4 w-4" />Add connection</Button>}
        />
      </Card>
    );
  }

  return (
    <>
      <MonitorBar feed={feed} items={items}/>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {items.map((t) => {
          // The registration's last error is a fault only on a trunk that does not work.
          const fault = feed.read(t).fault && t.status?.state !== "registering";
          return (
            <Card key={t.id} className={cn("flex min-w-0 flex-col p-3 sm:p-5", !t.enabled && "opacity-70")} data-testid={`trunk-${t.name}`}>
              <div className="flex items-start gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary"><Cable className="h-5 w-5" /></div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <button type="button" onClick={() => onHealth(t)} className="truncate text-[15px] font-semibold hover:text-primary hover:underline">{t.name}</button>
                    {t.is_default_outbound && <Badge tone="primary"><Star className="h-3 w-3" />Default</Badge>}
                    {!t.is_default_outbound && t.failover_order != null && <Badge tone="info">Fallback {t.failover_order}</Badge>}
                    {t.kind !== "carrier" && <Badge>{KIND_LABEL[t.kind]}</Badge>}
                  </div>
                  <div className="truncate font-mono text-[12.5px] text-muted-fg">{t.host}:{t.port} · {t.transport.toUpperCase()}</div>
                </div>
                {isAdmin && <Switch aria-label={"Enable trunk "+t.name} checked={t.enabled} onCheckedChange={(v) => save.mutate({ t, body: { enabled: v } })} />}
              </div>

              <ConnectionCard trunk={t} feed={feed}/>
              {t.enabled && t.register && t.status?.last_error && t.status.state !== "up" && (
                <p className={cn("mt-1.5 break-words rounded-lg px-2.5 py-1.5 text-[12px]", t.status.state === "registering" ? "bg-warning/10 text-warning" : fault ? "bg-danger/5 text-danger" : "bg-subtle text-muted-fg")} title={t.status.last_error}>
                  {t.status.state === "registering" ? "Last try: " : fault ? "" : "Registration: "}{t.status.last_error}
                </p>
              )}

              <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-2.5 text-[12.5px]">
                <Fact label="Sign-in">
                  {t.auth_mode === "ip"
                    ? <span className="inline-flex items-center gap-1"><ShieldCheck className="h-3.5 w-3.5 text-muted-fg" />By IP address</span>
                    : <span className="inline-flex items-center gap-1"><KeyRound className="h-3.5 w-3.5 text-muted-fg" />{t.username}{t.register ? ", registers" : ""}</span>}
                </Fact>
                <Fact label="Caller ID">
                  {t.caller_id_mode === "trunk_number" ? <span className="font-mono">{t.caller_id_number}</span> : t.caller_id_mode === "extension" ? "Caller's direct number" : "Kept as is"}
                  {t.caller_id_name && <span className="block truncate text-[11.5px] text-muted-fg">{t.caller_id_name}</span>}
                </Fact>
                <Fact label="Dial prefix">{t.outbound_prefix ? <span className="font-mono">{t.outbound_prefix}</span> : <span className="text-muted-fg">None</span>}</Fact>
                <Fact label="Channels">{t.max_channels ?? <span className="text-muted-fg">No limit</span>}{(t.max_inbound || t.max_outbound) && <span className="block text-[11.5px] text-muted-fg">{t.max_inbound ? `${t.max_inbound} in` : ""}{t.max_inbound && t.max_outbound ? " · " : ""}{t.max_outbound ? `${t.max_outbound} out` : ""}</span>}</Fact>
                <Fact label="Security">{t.transport === "tls" ? `TLS${t.srtp !== "off" ? ` + SRTP${t.srtp === "required" ? " required" : ""}` : ""}` : t.srtp !== "off" ? "SRTP offered" : <span className="text-muted-fg">Not encrypted</span>}</Fact>
                <Fact label="Direction">{t.allow_inbound && t.allow_outbound ? "In and out" : t.allow_inbound ? "Incoming only" : t.allow_outbound ? "Outgoing only" : <span className="text-warning">Blocked both ways</span>}</Fact>
              </dl>
              <div className="mt-3 flex flex-wrap gap-1">{t.codecs.map((c) => <Badge key={c}>{CODECS.find((x) => x.id === c)?.label ?? c}</Badge>)}</div>
              {t.auth_mode === "register" && !t.has_password && <p className="mt-3 text-[12px] text-warning">No password saved yet.</p>}

              <div className="mt-auto flex flex-wrap items-center gap-2 pt-4 text-[12px] text-muted-fg">
                <span className="flex-1">{t.did_count === 1 ? "1 number" : `${t.did_count} numbers`} on this trunk</span>
                <Button size="sm" variant="ghost" onClick={() => onHealth(t)}><Activity className="h-3.5 w-3.5" />Troubleshoot</Button>
                {isAdmin && (
                  <Menu>
                    <MenuTrigger asChild><Button size="iconSm" variant="ghost" aria-label={`More for ${t.name}`}><MoreHorizontal className="h-4 w-4" /></Button></MenuTrigger>
                    <MenuContent>
                      <MenuItem icon={<Pencil className="h-4 w-4" />} onSelect={() => onEdit(t)}>Edit</MenuItem>
                      {!t.is_default_outbound && <MenuItem icon={<Star className="h-4 w-4" />} onSelect={() => save.mutate({ t, body: { is_default_outbound: true } })}>Use for outgoing calls</MenuItem>}
                      <MenuSeparator />
                      <MenuItem danger icon={<Trash2 className="h-4 w-4" />} onSelect={() => setDeleting(t)}>Delete</MenuItem>
                    </MenuContent>
                  </Menu>
                )}
              </div>
            </Card>
          );
        })}
      </div>
      <ConfirmDelete
        open={!!deleting}
        title={`Delete ${deleting?.name}?`}
        description={`Calls in progress on it are cut off and its password is erased. ${deleting?.did_count ? "Its numbers stay and will be accepted on any of your trunks." : ""}`}
        busy={remove.isPending}
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting)}
        action="Delete trunk"
      />
    </>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11.5px] uppercase tracking-wide text-muted-fg">{label}</dt>
      <dd className="mt-0.5 truncate">{children}</dd>
    </div>
  );
}

function Section({ title, children, hint }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="space-y-3">
      <div>
        <h3 className="text-[13.5px] font-semibold">{title}</h3>
        {hint && <p className="text-[12.5px] text-muted-fg">{hint}</p>}
      </div>
      {children}
    </section>
  );
}

function Choice({ active, onClick, icon, title, text }: { active: boolean; onClick: () => void; icon: ReactNode; title: string; text: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn("flex items-start gap-3 rounded-xl border p-3 text-left transition-colors", active ? "border-primary bg-primary/5 ring-4 ring-primary/10" : "border-border hover:bg-subtle")}
    >
      <span className={cn("mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg", active ? "bg-primary text-primary-fg" : "bg-muted text-muted-fg")}>{icon}</span>
      <span>
        <span className="block text-[13.5px] font-medium">{title}</span>
        <span className="block text-[12px] text-muted-fg">{text}</span>
      </span>
    </button>
  );
}

function Toggle({ id, label, hint, checked, onChange }: { id: string; label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label htmlFor={id} className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-border p-3">
      <span className="min-w-0">
        <span className="block text-[13px] font-medium">{label}</span>
        {hint && <span className="block text-[12px] text-muted-fg">{hint}</span>}
      </span>
      <Switch id={id} checked={checked} onCheckedChange={onChange} />
    </label>
  );
}

function Segmented<T extends string>({ value, onChange, options }: { value: T; onChange: (v: T) => void; options: Array<{ value: T; label: ReactNode }> }) {
  return (
    <div className="inline-flex rounded-lg bg-muted p-1" role="radiogroup">
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={value === o.value} onClick={() => onChange(o.value)}
          className={cn("inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-[13px] font-medium", value === o.value ? "bg-card text-fg shadow-sm" : "text-muted-fg hover:text-fg")}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

const portFor = (t: string) => (t === "tls" ? 5061 : 5060);

const ADVANCED_FIELDS = new Set(["auth_username", "sip_domain", "outbound_proxy", "outbound_proxy_port", "register_expiry_s", "public_address",
  "srtp", "tls_verify", "dtmf_mode", "identity_header", "max_inbound", "max_outbound", "max_cps", "max_call_s"]);
const n2s = (v: number | null | undefined) => (v == null ? "" : String(v));
const s2n = (v: string) => (v.trim() ? Number(v) : null);

export function TrunkDialog({ tid, trunk, template: tpl0, dialing, onClose }: { tid: string; trunk?: Trunk; template?: TrunkTemplate; dialing?: Dialing; onClose: () => void }) {
  const qc = useQueryClient();
  const tpl = tpl0 ?? templateById(trunk?.template_id);
  const d = tpl0?.defaults ?? {};
  const [advanced, setAdvanced] = useState(false);
  const [f, setF] = useState(() => ({
    name: trunk?.name ?? (tpl0 && !tpl0.id.startsWith("generic") ? tpl0.name : ""),
    host: trunk?.host ?? d.host ?? "",
    port: String(trunk?.port ?? d.port ?? 5060),
    transport: trunk?.transport ?? d.transport ?? "udp",
    auth_mode: trunk?.auth_mode ?? d.auth_mode ?? "register",
    username: trunk?.username ?? "",
    register: trunk?.register ?? d.register ?? true,
    cidrs: (trunk?.inbound_cidrs ?? d.inbound_cidrs ?? []).join("\n"),
    codecs: trunk?.codecs ?? d.codecs ?? ["PCMA", "PCMU"],
    kind: trunk?.kind ?? tpl0?.kind ?? "carrier",
    auth_username: trunk?.auth_username ?? "",
    sip_domain: trunk?.sip_domain ?? "",
    outbound_proxy: trunk?.outbound_proxy ?? "",
    outbound_proxy_port: n2s(trunk?.outbound_proxy_port),
    register_expiry_s: String(trunk?.register_expiry_s ?? 300),
    tls_verify: trunk?.tls_verify ?? d.tls_verify ?? true,
    srtp: trunk?.srtp ?? d.srtp ?? "off",
    dtmf_mode: trunk?.dtmf_mode ?? d.dtmf_mode ?? "rfc2833",
    t38: trunk?.t38 ?? false,
    allow_refer: trunk?.allow_refer ?? d.allow_refer ?? false,
    allow_replaces: trunk?.allow_replaces ?? true,
    send_diversion: trunk?.send_diversion ?? true,
    identity_header: trunk?.identity_header ?? d.identity_header ?? "pai",
    privacy: trunk?.privacy ?? true,
    public_address: trunk?.public_address ?? "",
    allow_inbound: trunk?.allow_inbound ?? true,
    allow_outbound: trunk?.allow_outbound ?? true,
    max_inbound: n2s(trunk?.max_inbound),
    max_outbound: n2s(trunk?.max_outbound),
    max_cps: n2s(trunk?.max_cps),
    max_call_s: trunk?.max_call_s ? String(Math.round(trunk.max_call_s / 60)) : "",
    inbound_e164: trunk?.inbound_e164 ?? true,
    caller_id_mode: trunk?.caller_id_mode ?? "trunk_number",
    caller_id_number: trunk?.caller_id_number ?? "",
    caller_id_name: trunk?.caller_id_name ?? "",
    is_default_outbound: trunk?.is_default_outbound ?? false,
    outbound_prefix: trunk?.outbound_prefix ?? "",
    max_channels: trunk?.max_channels ? String(trunk.max_channels) : "",
    enabled: trunk?.enabled ?? false,
  }));
  const feed = useTrunkMonitor(tid);
  const verdict = trunk && feed.read(trunk);
  const [password, setPassword] = useState("");
  const [clearPassword, setClearPassword] = useState(false);
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((p) => ({ ...p, [k]: v }));

  const [review,setReview]=useState(0);
  const [confirmation,confirmName]=useState("");
  const makeBody=()=>{
      const body: Record<string, unknown> = {
        name: f.name.trim(), host: f.host.trim(), port: Number(f.port) || 5060, transport: f.transport, auth_mode: f.auth_mode,
        username: f.auth_mode === "register" ? f.username.trim() || null : null,
        register: f.auth_mode === "register" && f.register,
        inbound_cidrs: f.cidrs.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean),
        codecs: f.codecs, caller_id_mode: f.caller_id_mode,
        caller_id_number: f.caller_id_number.trim() || null, caller_id_name: f.caller_id_name.trim() || null,
        is_default_outbound: f.is_default_outbound, outbound_prefix: f.outbound_prefix.trim() || null,
        max_channels: f.max_channels ? Number(f.max_channels) : null, enabled: f.enabled,
        kind: f.kind, auth_username: f.auth_mode === "register" ? f.auth_username.trim() || null : null,
        sip_domain: f.sip_domain.trim() || null, outbound_proxy: f.outbound_proxy.trim() || null, outbound_proxy_port: s2n(f.outbound_proxy_port),
        register_expiry_s: Number(f.register_expiry_s) || 300, tls_verify: f.tls_verify, srtp: f.srtp, dtmf_mode: f.dtmf_mode, t38: f.t38,
        allow_refer: f.allow_refer, allow_replaces: f.allow_replaces, send_diversion: f.send_diversion, identity_header: f.identity_header,
        privacy: f.privacy, public_address: f.public_address.trim() || null, allow_inbound: f.allow_inbound, allow_outbound: f.allow_outbound,
        max_inbound: s2n(f.max_inbound), max_outbound: s2n(f.max_outbound), max_cps: s2n(f.max_cps),
        max_call_s: trunk?.max_call_s && f.max_call_s===String(Math.round(trunk.max_call_s/60)) ? trunk.max_call_s : f.max_call_s.trim() ? Number(f.max_call_s) * 60 : null, inbound_e164: f.inbound_e164,
      };
      if (!trunk && tpl0) body.template_id = tpl0.id;
      if (f.auth_mode === "ip") body.password = null;
      else if (clearPassword) body.password = null;
      else if (password) body.password = password;
      return body;
  };
  const preview=makeBody();
  const old=trunk as unknown as Record<string, unknown>|undefined;
  const changed=Object.keys(preview).filter(k=>k==="password"?!!preview.password||!!trunk?.has_password:JSON.stringify(old?.[k])!==JSON.stringify(preview[k]));
  const display=(v:unknown)=>v==null?"—":Array.isArray(v)?v.join(", ")||"None":typeof v==="boolean"?v?"On":"Off":String(v);
  const save = useMutation({
    mutationFn: async () => {
      if (!review||Date.now()-review>300000||confirmation!==f.name.trim()) throw new Error("Review expired. Check the settings and try again.");
      const body=makeBody();
      if(trunk){
        const current=await api<Trunk>("/tenants/"+tid+"/trunks/"+trunk.id);
        if(current.updated_at!==trunk.updated_at)throw new Error("This trunk has changed. Close and reopen it before saving.");
        if(trunk.has_password && !Object.hasOwn(body,"password") && changed.some(k=>["host","port","transport","sip_domain","outbound_proxy","outbound_proxy_port","auth_username","username","tls_verify"].includes(k))) throw new Error("Enter the carrier password again when changing the registration endpoint or credentials.");
      }
      if(f.enabled && f.auth_mode==="register" && (clearPassword||(!password&&!trunk?.has_password)))throw new Error("Enter the carrier password before enabling registration.");
      const saved=await (trunk ? patch<Trunk>(`/tenants/${tid}/trunks/${trunk.id}`, body) : post<Trunk>(`/tenants/${tid}/trunks`, body));
      const current=await api<Trunk>("/tenants/"+tid+"/trunks/"+saved.id).catch(()=>null);
      return {saved,verified:current?.updated_at===saved.updated_at&&current?.enabled===saved.enabled&&current?.name===saved.name&&(!Object.hasOwn(body,"password")||current?.has_password===!!body.password)};
    },
    onError:()=>{setReview(0);confirmName("")},
    onSuccess: ({saved:r,verified}) => {
      if(verified)toast.success(r.name+(r.enabled?" saved. Check carrier status in Lines.":" saved and disabled."));
      else toast.warning("Save accepted. Check the current trunk settings before retrying.");
      qc.invalidateQueries({ queryKey: ["trunks", tid] });
      onClose();
    },
  });
  const err = save.error;
  const generic = err instanceof ApiError && !err.errors.length ? errorText(err) : err && !(err instanceof ApiError) ? errorText(err) : null;
  const cidrErr = err instanceof ApiError ? err.errors.find((e) => e.field.startsWith("inbound_cidrs"))?.message : undefined;
  // A refused advanced setting opens the section, so the message is never hidden.
  useEffect(() => {
    if (err instanceof ApiError && err.errors.some((e) => ADVANCED_FIELDS.has(e.field))) setAdvanced(true);
  }, [err]);
  const toggleCodec = (c: string) => set("codecs", f.codecs.includes(c) ? f.codecs.filter((x) => x !== c) : [...f.codecs, c]);

  function submit(e: FormEvent) {
    e.preventDefault();
    if(!review){confirmName("");setReview(Date.now());return;}
    if(confirmation===f.name.trim() && !save.isPending)save.mutate();
  }

  if(review)return <Dialog open wide title="Review SIP connection" description={f.enabled?"Saving may affect live traffic or start carrier registration.":"The trunk will be disabled after saving."} onOpenChange={v=>{if(!v&&!save.isPending)setReview(0)}}
      footer={<><Button variant="secondary" disabled={save.isPending} onClick={()=>setReview(0)}>Back to settings</Button><Button disabled={confirmation!==f.name.trim()||save.isPending} loading={save.isPending} onClick={()=>save.mutate()}>Confirm and save</Button></>}>
      <p className="mb-3 text-sm"><strong>{trunk?.name??"New connection"}</strong> · {f.transport.toUpperCase()} · {f.host}:{f.port}</p>
      {trunk?.enabled&&!f.enabled&&<p className="text-danger">This will disable an active trunk.</p>}
      {f.is_default_outbound&&!trunk?.is_default_outbound&&<p className="text-danger">This will change the default outbound trunk.</p>}
      <dl className="divide-y text-sm">{changed.map(k=><div className="grid grid-cols-3 gap-2 break-words py-2" key={k}><dt className="capitalize text-muted-fg">{k.replaceAll("_"," ")}</dt><dd>{k==="password"?trunk?.has_password?"Stored":"None":display(old?.[k])}</dd><dd className="font-medium">{k==="password"?preview.password?"Replace securely":"Remove":display(preview[k])}</dd></div>)}</dl>
      <label className="mt-4 block text-sm">Type <b>{f.name.trim()}</b> to confirm<Input autoComplete="off" value={confirmation} onChange={e=>confirmName(e.target.value)} /></label>
    </Dialog>;
  return (
    <Dialog
      open
      wide
      onOpenChange={(v) => !v && onClose()}
      title={trunk ? `Edit ${trunk.name}` : tpl0 ? `Add ${tpl0.name}` : "Add a SIP trunk"}
      description={tpl0?.description ?? "Use the details from your carrier's welcome email or portal."}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button type="submit" form="trunk-form" loading={save.isPending} disabled={!changed.length || !f.name.trim() || !f.host.trim() || !f.codecs.length}>Review changes</Button></>}
    >
      <form id="trunk-form" onSubmit={submit} className="space-y-6">
        {generic && <p className="rounded-lg bg-danger/5 px-3 py-2 text-[13px] text-danger">{generic}</p>}
        {trunk?.enabled && trunk.status && trunk.status.state !== "up" && trunk.status.last_error && (
          <p className={cn("flex items-start gap-2 rounded-lg px-3 py-2 text-[13px]", verdict?.fault ? "bg-danger/5 text-danger" : "bg-subtle text-muted-fg")}>
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <span><span className="font-medium">{verdict?.working ? "Working, but registration" : "Registration"} {STATE[trunk.status.state].label.toLowerCase()}:</span> {trunk.status.last_error}</span>
          </p>
        )}

        {tpl && (tpl.notes.length > 0 || tpl.docs_url) && (
          <div className="rounded-xl border border-info/25 bg-info/5 px-4 py-3 text-[12.5px]">
            <div className="mb-1 flex flex-wrap items-center gap-2 font-medium">
              Template: {tpl.name}{!tpl.verified && <Badge>Not tested with a live account yet</Badge>}
              {tpl.docs_url && <a href={tpl.docs_url} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-0.5 font-normal text-primary hover:underline">Provider's guide<ExternalLink className="h-3 w-3" /></a>}
            </div>
            <ul className="list-disc space-y-0.5 pl-4 text-muted-fg">{tpl.notes.map((n) => <li key={n}>{fromServer(n)}</li>)}</ul>
          </div>
        )}

        <Section title={f.kind === "carrier" ? "Carrier" : fromServer(KIND_LABEL[f.kind])}>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name" htmlFor="t-name" error={fe(err, "name")} hint="For you, e.g. the carrier and the site">
              <Input id="t-name" value={f.name} onChange={(e) => set("name", e.target.value)} placeholder="du main line" autoFocus />
            </Field>
            <Field label="SIP server" htmlFor="t-host" error={fe(err, "host")} hint="Host name or IPv4 address. IPv6 isn't supported yet.">
              <Input id="t-host" value={f.host} onChange={(e) => set("host", e.target.value.replace(/^sips?:/i, ""))} placeholder={tpl?.host_hint ?? "sip.carrier.example"} className="font-mono" />
            </Field>
            <Field label="Type of connection" htmlFor="t-kind" error={fe(err, "kind")}>
              <Select id="t-kind" value={f.kind} onValueChange={(v) => set("kind", v as Trunk["kind"])}
                options={(Object.keys(KIND_LABEL) as Array<Trunk["kind"]>).map((k) => ({ value: k, label: fromServer(KIND_LABEL[k]) }))} />
            </Field>
            <div className="flex flex-wrap items-end gap-2 sm:col-span-1">
              <Toggle id="t-in" label="Incoming calls" checked={f.allow_inbound} onChange={(v) => set("allow_inbound", v)} />
              <Toggle id="t-out" label="Outgoing calls" checked={f.allow_outbound} onChange={(v) => set("allow_outbound", v)} />
            </div>
            <Field label="Transport">
              <Segmented value={f.transport} onChange={(v) => { if (f.port === String(portFor(f.transport))) set("port", String(portFor(v))); set("transport", v); }}
                options={[{ value: "udp", label: "UDP" }, { value: "tcp", label: "TCP" }, { value: "tls", label: "TLS" }]} />
            </Field>
            <Field label="Port" htmlFor="t-port" error={fe(err, "port")}
              hint={f.transport === "tls" ? (f.port === "5061" ? "TLS uses port 5061" : "TLS normally uses port 5061; keep this only if the carrier says so") : f.port === "5060" ? undefined : "Usually 5060 for UDP and TCP"}>
              <Input id="t-port" value={f.port} onChange={(e) => set("port", e.target.value.replace(/\D/g, "").slice(0, 5))} inputMode="numeric" className="w-28 font-mono" />
            </Field>
          </div>
        </Section>

        <Section title="How the carrier knows it's you">
          <div className="grid gap-3 sm:grid-cols-2">
            <Choice active={f.auth_mode === "register"} onClick={() => {if(f.auth_mode!=="register") setF(prev=>({...prev,auth_mode:"register",register:true}))}} icon={<KeyRound className="h-4 w-4" />} title="Username and password" text="Most carriers. We sign in, and usually register so they can send calls to us." />
            <Choice active={f.auth_mode === "ip"} onClick={() => set("auth_mode", "ip")} icon={<ShieldCheck className="h-4 w-4" />} title="By IP address" text="The carrier trusts this appliance's public address. Nothing to sign in with." />
          </div>
          {f.auth_mode === "register" ? (
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Username" htmlFor="t-user" error={fe(err, "username")}>
                <Input id="t-user" value={f.username} onChange={(e) => set("username", e.target.value)} autoComplete="off" className="font-mono" />
              </Field>
              <Field label="Password" htmlFor="t-pass" error={fe(err, "password")}
                hint={trunk?.has_password && !clearPassword ? <>Saved. Type a new one to replace it, or <button type="button" className="text-primary hover:underline" onClick={() => { setClearPassword(true); setPassword(""); }}>remove it</button>.</> : clearPassword ? <>Will be removed when you save. <button type="button" className="text-primary hover:underline" onClick={() => setClearPassword(false)}>Keep it</button></> : "Stored on the appliance and never shown again."}>
                <Input id="t-pass" type="password" value={password} onChange={(e) => { setPassword(e.target.value); setClearPassword(false); }} autoComplete="new-password" placeholder={trunk?.has_password && !clearPassword ? "••••••••" : ""} />
              </Field>
              <label htmlFor="t-reg" className="flex cursor-pointer items-center justify-between gap-4 rounded-xl border border-border p-3 sm:col-span-2">
                <span>
                  <span className="block text-[13.5px] font-medium">Register with the carrier</span>
                  <span className="block text-[12.5px] text-muted-fg">Needed to receive calls on most username-and-password trunks. Turn off for outgoing-only trunks.</span>
                </span>
                <Switch id="t-reg" checked={f.register} onCheckedChange={(v) => set("register", v)} />
              </label>
            </div>
          ) : null}
          <Field label={f.auth_mode === "ip" ? "Carrier addresses" : "Carrier addresses (optional)"} htmlFor="t-cidrs" error={cidrErr}
            hint={f.auth_mode === "ip" ? "One per line, like 203.0.113.10 or 203.0.113.0/28. Calls from any other address are refused." : "Extra addresses the carrier sends calls from, if they differ from the SIP server."}>
            <Textarea id="t-cidrs" value={f.cidrs} onChange={(e) => set("cidrs", e.target.value)} className="min-h-[64px] font-mono" placeholder="203.0.113.0/28" aria-invalid={!!cidrErr} />
          </Field>
        </Section>

        <Section title="Outgoing calls">
          <label htmlFor="t-def" className="flex cursor-pointer items-center justify-between gap-4 rounded-xl border border-border p-3">
            <span>
              <span className="block text-[13.5px] font-medium">Use for outgoing calls by default</span>
              <span className="block text-[12.5px] text-muted-fg">Calls to outside numbers go out on this trunk unless a dial prefix picks another one. Replaces the current default.</span>
            </span>
            <Switch id="t-def" checked={f.is_default_outbound} onCheckedChange={(v) => set("is_default_outbound", v)} />
          </label>
          {f.caller_id_mode === "extension" && (
            <p className="rounded-lg bg-muted px-3 py-2 text-[12.5px] text-muted-fg">
              Callers show their own direct number: the one marked <span className="font-medium text-fg">Caller ID</span> for their extension on the Numbers tab, or their only number if they have just one. Anyone else shows the trunk number.
            </p>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Caller ID sent" htmlFor="t-cid">
              <Select id="t-cid" value={f.caller_id_mode} onValueChange={(v) => set("caller_id_mode", v as Trunk["caller_id_mode"])} options={CALLER_ID} />
            </Field>
            <Field label="Trunk number" htmlFor="t-cidnum" error={fe(err, "caller_id_number")}
              hint={f.caller_id_mode === "trunk_number" ? undefined : f.caller_id_mode === "extension" ? "Shown for people with no direct number" : "Optional"}>
              <NumberInput id="t-cidnum" value={f.caller_id_number} onChange={(v) => set("caller_id_number", v)} dialing={dialing} placeholder={dialing?.country_code ? "04 234 5678" : "+97142345678"} />
            </Field>
            <Field label="Caller ID name" htmlFor="t-cidname" error={fe(err, "caller_id_name")} hint="Optional. Shown next to the number where the carrier passes names on.">
              <Input id="t-cidname" value={f.caller_id_name} onChange={(e) => set("caller_id_name", e.target.value.replace(/["<>\\]/g, "").slice(0, 64))} placeholder="Acme Support" />
            </Field>
            <Field label="Dial prefix" htmlFor="t-prefix" error={fe(err, "outbound_prefix")} hint="Optional. Dialling it first uses this trunk; it is removed before sending.">
              <Input id="t-prefix" value={f.outbound_prefix} onChange={(e) => set("outbound_prefix", e.target.value.replace(/\D/g, "").slice(0, 4))} placeholder="9" className="block w-28 font-mono" inputMode="numeric" />
            </Field>
            <Field label="Simultaneous calls" htmlFor="t-max" error={fe(err, "max_channels")} hint="What your contract allows. Empty means no limit.">
              <Input id="t-max" value={f.max_channels} onChange={(e) => set("max_channels", e.target.value.replace(/\D/g, "").slice(0, 5))} placeholder="30" className="block w-28" inputMode="numeric" />
            </Field>
          </div>
        </Section>

        <Section title="Audio codecs" hint="Offered in this order. Pick what the carrier supports; G.711 works almost everywhere.">
          <div className="grid gap-2 sm:grid-cols-2">
            {CODECS.filter((c) => c.id !== "G729" || f.codecs.includes("G729")).map((c) => {
              const i = f.codecs.indexOf(c.id);
              return (
                <button key={c.id} type="button" onClick={() => toggleCodec(c.id)} aria-pressed={i >= 0}
                  className={cn("flex items-center gap-3 rounded-lg border px-3 py-2 text-left", i >= 0 ? "border-primary bg-primary/5" : "border-border hover:bg-subtle")}>
                  <span className={cn("flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold", i >= 0 ? "bg-primary text-primary-fg" : "border border-border")}>{i >= 0 ? i + 1 : ""}</span>
                  <span className="min-w-0">
                    <span className="block text-[13px] font-medium">{c.label}</span>
                    <span className="block truncate text-[11.5px] text-muted-fg">{c.hint}</span>
                  </span>
                </button>
              );
            })}
          </div>
          {fe(err, "codecs") && <p className="text-[12.5px] text-danger">{fe(err, "codecs")}</p>}
        </Section>

        <section className="rounded-xl border border-border">
          <button type="button" onClick={() => setAdvanced((v) => !v)} aria-expanded={advanced} className="flex w-full items-center gap-2 px-4 py-3 text-left">
            <SlidersHorizontal className="h-4 w-4 text-muted-fg" />
            <span className="flex-1"><span className="block text-[13.5px] font-semibold">Advanced SIP</span><span className="block text-[12px] text-muted-fg">Security, DTMF, headers, NAT, limits. The defaults suit most carriers.</span></span>
            <ChevronDown className={cn("h-4 w-4 text-muted-fg transition-transform", advanced && "rotate-180")} />
          </button>
          {advanced && (
            <div className="space-y-6 border-t border-border p-4">
              <Section title="Sign-in and server">
                <div className="grid gap-4 sm:grid-cols-2">
                  {f.auth_mode === "register" && (
                    <Field label="Authentication ID" htmlFor="t-authid" error={fe(err, "auth_username")} hint="Only if the carrier gave one that differs from the username">
                      <Input id="t-authid" value={f.auth_username} onChange={(e) => set("auth_username", e.target.value)} className="font-mono" autoComplete="off" />
                    </Field>
                  )}
                  <Field label="SIP domain" htmlFor="t-domain" error={fe(err, "sip_domain")} hint="Put in From and To when it differs from the server">
                    <Input id="t-domain" value={f.sip_domain} onChange={(e) => set("sip_domain", e.target.value)} className="font-mono" placeholder="carrier.example" />
                  </Field>
                  <Field label="Outbound proxy" htmlFor="t-proxy" error={fe(err, "outbound_proxy")} hint="Optional. Sends all requests through this address.">
                    <Input id="t-proxy" value={f.outbound_proxy} onChange={(e) => set("outbound_proxy", e.target.value.replace(/^sips?:/i, ""))} className="font-mono" />
                  </Field>
                  <Field label="Proxy port" htmlFor="t-proxyport" error={fe(err, "outbound_proxy_port")}>
                    <Input id="t-proxyport" value={f.outbound_proxy_port} onChange={(e) => set("outbound_proxy_port", e.target.value.replace(/\D/g, "").slice(0, 5))} className="w-28 font-mono" inputMode="numeric" placeholder="5060" />
                  </Field>
                  {f.auth_mode === "register" && f.register && (
                    <Field label="Re-register every (seconds)" htmlFor="t-exp" error={fe(err, "register_expiry_s")}>
                      <Input id="t-exp" value={f.register_expiry_s} onChange={(e) => set("register_expiry_s", e.target.value.replace(/\D/g, "").slice(0, 5))} className="w-28" inputMode="numeric" />
                    </Field>
                  )}
                  <Field label="Public address" htmlFor="t-pub" error={fe(err, "public_address")} hint="Only if calls connect with no audio: the address the carrier should send audio to">
                    <Input id="t-pub" value={f.public_address} onChange={(e) => set("public_address", e.target.value)} className="font-mono" placeholder="Detected automatically" />
                  </Field>
                </div>
              </Section>

              <Section title="Security">
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="Encrypt audio (SRTP)" error={fe(err, "srtp")} hint={f.srtp === "required" && f.transport !== "tls" ? "Requiring SRTP needs the TLS transport" : undefined}>
                    <Segmented value={f.srtp} onChange={(v) => set("srtp", v)} options={[{ value: "off", label: "Off" }, { value: "offer", label: "If possible" }, { value: "required", label: "Required" }]} />
                  </Field>
                  {f.transport === "tls" && <Toggle id="t-tlsv" label="Check the carrier's certificate" hint="Calls check the certificate chain; Check now also checks the host name. Turn off only for a lab carrier with a self-signed certificate" checked={f.tls_verify} onChange={(v) => set("tls_verify", v)} />}
                </div>
              </Section>

              <Section title="Calls and headers">
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="Keypad tones (DTMF)" htmlFor="t-dtmf" hint={f.dtmf_mode === "inband" ? fromServer(PHONE_SIDE_LIMITS.inband) : undefined}>
                    <Select id="t-dtmf" value={f.dtmf_mode} onValueChange={(v) => set("dtmf_mode", v as Trunk["dtmf_mode"])} options={[
                      { value: "rfc2833", label: "RFC 2833 / 4733 (most carriers)" }, { value: "info", label: "SIP INFO" },
                      { value: "auto", label: "Detect automatically" }, { value: "inband", label: "In the audio (not available yet)" },
                    ]} />
                  </Field>
                  <Field label="Caller identity header" htmlFor="t-idh">
                    <Select id="t-idh" value={f.identity_header} onValueChange={(v) => set("identity_header", v as Trunk["identity_header"])} options={[
                      { value: "pai", label: "P-Asserted-Identity" }, { value: "rpid", label: "Remote-Party-ID (older carriers)" }, { value: "none", label: "None" },
                    ]} />
                  </Field>
                  <Toggle id="t-priv" label="Honour withheld numbers" hint="Callers who hide their number are sent with Privacy: id. Turning this off is not enforced yet" checked={f.privacy} onChange={(v) => set("privacy", v)} />
                  <Toggle id="t-e164" label="Show incoming numbers as +E.164" hint="Uses your dialling country, so 050… shows as +97150…" checked={f.inbound_e164} onChange={(v) => set("inbound_e164", v)} />
                  <Toggle id="t-div" label="Send Diversion on forwarded calls" hint="Tells the carrier which of your numbers forwarded the call" checked={f.send_diversion} onChange={(v) => set("send_diversion", v)} />
                  <Toggle id="t-refer" label="Let the carrier transfer calls (REFER)" hint="Hands transferred calls back to the carrier, freeing channels" checked={f.allow_refer} onChange={(v) => set("allow_refer", v)} />
                  <Toggle id="t-repl" label="Support Replaces" hint="Attended transfer and call pickup across systems" checked={f.allow_replaces} onChange={(v) => set("allow_replaces", v)} />
                  <Toggle id="t-t38" label="Fax (T.38)" hint={fromServer(PHONE_SIDE_LIMITS.t38)} checked={f.t38} onChange={(v) => set("t38", v)} />
                </div>
              </Section>

              <Section title="Limits" hint="Empty means no limit. The total above still applies.">
                <div className="grid gap-4 sm:grid-cols-4">
                  <Field label="Incoming calls" htmlFor="t-maxin" error={fe(err, "max_inbound")}>
                    <Input id="t-maxin" value={f.max_inbound} onChange={(e) => set("max_inbound", e.target.value.replace(/\D/g, "").slice(0, 5))} inputMode="numeric" />
                  </Field>
                  <Field label="Outgoing calls" htmlFor="t-maxout" error={fe(err, "max_outbound")}>
                    <Input id="t-maxout" value={f.max_outbound} onChange={(e) => set("max_outbound", e.target.value.replace(/\D/g, "").slice(0, 5))} inputMode="numeric" />
                  </Field>
                  <Field label="New calls per second" htmlFor="t-cps" error={fe(err, "max_cps")}>
                    <Input id="t-cps" value={f.max_cps} onChange={(e) => set("max_cps", e.target.value.replace(/\D/g, "").slice(0, 4))} inputMode="numeric" />
                  </Field>
                  <Field label="Longest call (minutes)" htmlFor="t-maxlen" error={fe(err, "max_call_s")}>
                    <Input id="t-maxlen" value={f.max_call_s} onChange={(e) => set("max_call_s", e.target.value.replace(/\D/g, "").slice(0, 4))} inputMode="numeric" />
                  </Field>
                </div>
              </Section>
            </div>
          )}
        </section>
      </form>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------------------------

function useTargets(tid: string) {
  const acd = useServiceAvailable("acd");
  const ivr = useServiceAvailable("ivr-studio");
  const groups = useQuery({ queryKey: ["did-groups", tid], queryFn: () => api<Page<{ id:string; enabled:boolean; name: string; number: string }>>(`/tenants/${tid}/ring-groups`) });
  const exts = useQuery({ queryKey: ["extensions", tid], queryFn: () => api<Page<Extension>>(`/tenants/${tid}/extensions`) });
  const queues = useQuery({ queryKey: ["acd", tid, "queues"], enabled: acd, queryFn: () => svc<Page<AcdQueue>>("acd", `tenants/${tid}/queues?limit=200`) });
  const flows = useQuery({ queryKey: ["ivr", tid, "flows"], enabled: ivr, queryFn: () => svc<Page<IvrFlow>>("ivr-studio", `tenants/${tid}/ivr/flows?limit=200`) });
  return {
    disabledGroups: new Set((groups.data?.items ?? []).filter(g=>g.enabled===false).flatMap(g=>[g.number,g.id])),
    disabledQueues: new Set((queues.data?.items ?? []).filter(q=>q.enabled===false && q.number).map(q=>q.number!)),
    groups: (groups.data?.items ?? []).map(g => ({ value: g.number, label: g.number + " · " + g.name })),
    extensions: (exts.data?.items ?? []).map((e) => ({ value: e.extension, label: `${e.extension} · ${e.display_name ?? "No name"}` })),
    queues: queues.data ? queues.data.items.filter((q) => q.number).map((q) => ({ value: q.number!, label: `${q.number} · ${q.display_name || q.name}` })) : null,
    flows: flows.data ? flows.data.items.map((f) => ({ value: f.id, label: f.published_version ? f.name : `${f.name} (draft, not published)` })) : null,
    unpublished: new Set((flows.data?.items ?? []).filter((f) => !f.published_version).map((f) => f.id)),
  };
}

function targetText(d: Pick<Did, "target_type" | "target_value">, t: ReturnType<typeof useTargets>) {
  const list = d.target_type === "ring_group" ? t.groups : d.target_type === "queue" ? t.queues : d.target_type === "ivr" ? t.flows : t.extensions;
  const hit = list?.find((o) => o.value === d.target_value)?.label;
  if (d.target_type === "ivr") return hit ?? `Flow ${d.target_value.slice(0, 8)}`;
  return hit ?? d.target_value;
}

function NumberList({ tid, isAdmin, q, trunks, onEdit, onAdd }: {
  tid: string; isAdmin: boolean; q: ReturnType<typeof useQuery<Page<Did>>>; trunks: Trunk[]; onEdit: (d: Did) => void; onAdd: () => void;
}) {
  const qc = useQueryClient();
  const targets = useTargets(tid);
  const disabledTrunks = new Set(trunks.filter(t=>t.enabled===false).map(t=>t.id));
  const trunkBlocked = (d:Did) => !!d.trunk_id && disabledTrunks.has(d.trunk_id);
  const destinationIssue = (d:Did) =>
    d.target_type==="ring_group" && targets.disabledGroups.has(d.target_value) ? "Ring group disabled" :
    d.target_type==="queue" && targets.disabledQueues.has(d.target_value) ? "Queue disabled" :
    d.target_type==="ivr" && targets.unpublished.has(d.target_value) ? "IVR unpublished" : null;
  const [search, setSearch] = useState("");
  const [deleting, setDeleting] = useState<Did | null>(null);
  const refresh = () => { qc.invalidateQueries({ queryKey: ["dids", tid] }); qc.invalidateQueries({ queryKey: ["trunks", tid] }); };
  const toggle = useMutation({
    mutationFn: (d: Did) => patch<Did>(`/tenants/${tid}/dids/${d.id}`, { enabled: !d.enabled }),
    onSuccess: (r) => { toast.success(`${showNumber(r.e164)} turned ${r.enabled ? "on" : "off"}`); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const remove = useMutation({
    mutationFn: (d: Did) => del(`/tenants/${tid}/dids/${d.id}`),
    onSuccess: () => { toast.success("Number removed"); setDeleting(null); refresh(); },
    onError: (e) => { setDeleting(null); toast.error(errorText(e)); },
  });
  const items = useMemo(() => {
    const s = search.replace(/[\s()-]/g, "").toLowerCase();
    return (q.data?.items ?? []).filter((d) => !s || d.e164.includes(s) || (d.description ?? "").toLowerCase().includes(s) || d.target_value.includes(s));
  }, [q.data, search]);

  const blocked = items.filter(d=>d.enabled && (trunkBlocked(d) || destinationIssue(d))).length;
  if (q.isLoading) return <Skeleton className="h-64" />;
  if (q.error) return <Card><EmptyState title="Numbers could not be loaded" description={errorText(q.error)} /></Card>;
  if (!q.data?.items.length) {
    return (
      <Card>
        <EmptyState
          icon={<PhoneIncoming />}
          title="No phone numbers yet"
          description={trunks.length ? "Add the numbers your carrier gave you and choose where each one rings: a person, a queue, an IVR menu or a voicemail box." : "Add a trunk first, then the numbers that come in on it."}
          action={isAdmin && trunks.length > 0 && <Button onClick={onAdd}><Plus className="h-4 w-4" />Add number</Button>}
        />
      </Card>
    );
  }

  return (
    <Card>
      <div className="flex flex-wrap items-center gap-3 border-b border-border px-5 py-3">
        <div className="relative w-full max-w-xs">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" />
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search numbers" className="pl-9" aria-label="Search numbers" />
        </div>
        <span className="ml-auto text-[12.5px] text-muted-fg">{items.length} of {q.data.items.length}</span>
      </div>
      {blocked>0 && <div role="status" className="border-b border-border bg-warning/5 px-5 py-3 text-sm" data-testid="number-warning">
        <strong>{blocked} enabled {blocked===1?"number needs":"numbers need"} review.</strong> Check the assigned trunk and destination before testing inbound calls.
      </div>}
      <Table>
        <thead><tr><Th>Number</Th><Th>Rings</Th><Th>Arrives on</Th><Th>On</Th>{isAdmin && <Th className="w-12" />}</tr></thead>
        <tbody>
          {items.map((d) => {
            const T = TARGET[d.target_type];
            return (
              <tr key={d.id} className={cn("hover:bg-subtle/60", !d.enabled && "opacity-60")}>
                <Td>
                  <div className="font-mono text-[13.5px] font-semibold">{showNumber(d.e164)}</div>
                  {d.description && <div className="text-[12px] text-muted-fg">{d.description}</div>}
                  {d.use_as_caller_id && <Badge tone="primary" className="mt-1"><PhoneOutgoing className="h-3 w-3" />Caller ID for {d.target_value}</Badge>}
                </Td>
                <Td>
                  <span className="inline-flex items-center gap-2">
                    <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/10 text-primary"><T.icon className="h-3.5 w-3.5" /></span>
                    <span><span className="block text-[12px] text-muted-fg">{T.label}</span><span className="block">{targetText(d, targets)}</span></span>
                  </span>
                  {destinationIssue(d) && <div className="mt-1 text-xs font-medium text-warning">{destinationIssue(d)}</div>}
                </Td>
                <Td>{d.trunk_name ?? <span className="text-muted-fg">Any trunk</span>}
                  {trunkBlocked(d) && <div className="mt-1 text-xs font-medium text-warning">Trunk disabled</div>}
                </Td>
                <Td>{isAdmin ? <Switch checked={d.enabled} onCheckedChange={() => toggle.mutate(d)} /> : d.enabled ? "Yes" : "No"}</Td>
                {isAdmin && (
                  <Td>
                    <Menu>
                      <MenuTrigger asChild><Button size="iconSm" variant="ghost" aria-label={`Actions for ${d.e164}`}><MoreHorizontal className="h-4 w-4" /></Button></MenuTrigger>
                      <MenuContent>
                        <MenuItem icon={<Pencil className="h-4 w-4" />} onSelect={() => onEdit(d)}>Edit</MenuItem>
                        <MenuSeparator />
                        <MenuItem danger icon={<Trash2 className="h-4 w-4" />} onSelect={() => setDeleting(d)}>Remove</MenuItem>
                      </MenuContent>
                    </Menu>
                  </Td>
                )}
              </tr>
            );
          })}
        </tbody>
      </Table>
      <ConfirmDelete
        open={!!deleting}
        title={`Remove ${deleting ? showNumber(deleting.e164) : ""}?`}
        description="Callers to this number hear that it is not in service. You can add it again later."
        busy={remove.isPending}
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting)}
        action="Remove number"
      />
    </Card>
  );
}

function DidDialog({ tid, did, trunks, dialing, onClose }: { tid: string; did?: Did; trunks: Trunk[]; dialing?: Dialing; onClose: () => void }) {
  const qc = useQueryClient();
  const targets = useTargets(tid);
  const [exact, setExact] = useState(!!did && !did.e164.startsWith("+"));
  const [e164, setE164] = useState(did?.e164 ?? "");
  const [callerId, setCallerId] = useState(did?.use_as_caller_id ?? false);
  const [description, setDescription] = useState(did?.description ?? "");
  const [trunk, setTrunk] = useState(did?.trunk_id ?? (trunks.length === 1 ? trunks[0]!.id : "any"));
  const [type, setType] = useState<TargetType>(did?.target_type ?? "extension");
  const [value, setValue] = useState(did?.target_value ?? "");
  const [enabled, setEnabled] = useState(did?.enabled ?? true);
  const options = type === "ring_group" ? targets.groups : type === "queue" ? targets.queues : type === "ivr" ? targets.flows : targets.extensions;

  useEffect(() => {
    if (did && type === did.target_type) setValue(did.target_value);
    else setValue("");
  }, [type]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = useMutation({
    mutationFn: () => {
      const body = {
        e164: e164.trim(), exact, description: description.trim() || null, trunk_id: trunk === "any" ? null : trunk,
        target_type: type, target_value: value.trim(), enabled, use_as_caller_id: type === "extension" && callerId,
      };
      return did ? patch<Did>(`/tenants/${tid}/dids/${did.id}`, body) : post<Did>(`/tenants/${tid}/dids`, body);
    },
    onSuccess: (r) => {
      toast.success(`${showNumber(r.e164)} ${did ? "saved" : "added"}`);
      qc.invalidateQueries({ queryKey: ["dids", tid] });
      qc.invalidateQueries({ queryKey: ["trunks", tid] });
      onClose();
    },
  });
  const err = save.error;
  const generic = err && !(err instanceof ApiError && err.errors.length) ? errorText(err) : null;

  return (
    <Dialog
      open
      wide
      onOpenChange={(v) => !v && onClose()}
      title={did ? `Edit ${showNumber(did.e164)}` : "Add a phone number"}
      description="Calls to this number are answered where you choose. Numbers not listed here hear that they are not in service."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button type="submit" form="did-form" loading={save.isPending} disabled={(exact ? trunk === "any" || !/^[0-9]{3,15}$/.test(e164.trim()) : !toE164(e164, dialing).ok) || !value.trim()}>{did ? "Save changes" : "Add number"}</Button></>}
    >
      <form id="did-form" onSubmit={(e) => { e.preventDefault(); save.mutate(); }} className="space-y-5">
        {generic && <p className="rounded-lg bg-danger/5 px-3 py-2 text-[13px] text-danger">{generic}</p>}
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2"><Toggle id="d-exact" label="Match exact digits from this trunk" hint="Keep leading zeroes and private numbers. Choose a specific trunk below." checked={exact} onChange={v => { setExact(v); if (v) setCallerId(false); }} /></div>
          <Field label="Number" htmlFor="d-num" error={fe(err, "e164")}
            hint={exact ? "Enter 3 to 15 digits as received" : !e164.trim() ? (dialing?.country_code ? `As you'd dial it locally${dialing.national_prefix ? ` (starting with ${dialing.national_prefix})` : ""}, or with +${dialing.country_code}` : "Start with + or 00 and the country code") : undefined}>
            {exact ? <Input id="d-num" inputMode="numeric" value={e164} onChange={e => setE164(e.target.value)} /> : <NumberInput id="d-num" value={e164} onChange={setE164} dialing={dialing} placeholder={dialing?.country_code ? `+${dialing.country_code} …` : "+971 4 234 5678"} autoFocus={!did} invalid={!!fe(err, "e164")} />}
          </Field>
          <Field label="Label" htmlFor="d-desc" error={fe(err, "description")} hint="Optional, e.g. Sales hotline">
            <Input id="d-desc" value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
        </div>

        <Field label="Rings">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
            {(Object.keys(TARGET) as TargetType[]).map((k) => {
              const T = TARGET[k];
              return (
                <button key={k} type="button" aria-pressed={type === k} onClick={() => setType(k)}
                  className={cn("flex flex-col items-center gap-1.5 rounded-xl border p-3 text-[13px] font-medium", type === k ? "border-primary bg-primary/5 text-primary ring-4 ring-primary/10" : "border-border hover:bg-subtle")}>
                  <T.icon className="h-4 w-4" />{T.label}
                </button>
              );
            })}
          </div>
        </Field>

        <Field
          label={type === "voicemail" ? "Mailbox" : TARGET[type].label}
          htmlFor="d-target"
          error={fe(err, "target_value")}
          hint={type === "queue" && !targets.queues ? "Queue number, like 8001" : type === "ivr" && !targets.flows ? "The IVR flow's id" : type === "voicemail" ? "The extension whose voicemail box takes the call" : undefined}
        >
          {options && options.length ? (
            <Select id="d-target" value={value} onValueChange={setValue} options={options} placeholder={`Choose ${type === "ivr" ? "a flow" : type === "queue" ? "a queue" : type === "ring_group" ? "a group" : "an extension"}`} />
          ) : options && !options.length ? (
            <p className="rounded-lg border border-dashed border-border px-3 py-2 text-[13px] text-muted-fg">
              {type === "ring_group" ? "Create a ring group in Departments first." : type === "queue" ? "No queues with a number yet. Give a queue a number on the Queues page." : type === "ivr" ? "No IVR flows yet. Build one on the IVRs page." : "No extensions yet. Create one on the Extensions page."}
            </p>
          ) : (
            <Input id="d-target" value={value} onChange={(e) => setValue(e.target.value)} className="font-mono" />
          )}
        </Field>

        {type === "extension" && !exact && (
          <label htmlFor="d-cid" className="flex cursor-pointer items-center justify-between gap-4 rounded-xl border border-border p-3">
            <span>
              <span className="block text-[13.5px] font-medium">Use as this person's caller ID</span>
              <span className="block text-[12.5px] text-muted-fg">
                Outgoing calls from {value || "the extension"} show this number, on trunks set to send the caller's own number. Replaces the number used now, if any.
              </span>
            </span>
            <Switch id="d-cid" checked={callerId} onCheckedChange={setCallerId} />
          </label>
        )}

        {type === "ivr" && value && targets.unpublished.has(value) && <p className="rounded-lg bg-warning/10 px-3 py-2 text-[12.5px] text-warning">This IVR has never been published, so callers to this number would get no answer. Publish it on the IVRs page first.</p>}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Arrives on" htmlFor="d-trunk" error={fe(err, "trunk_id")} hint="Pick a trunk only if the number must come in on it">
            <Select id="d-trunk" value={trunk} onValueChange={setTrunk} options={[{ value: "any", label: "Any of our trunks" }, ...trunks.map((t) => ({ value: t.id, label: t.name }))]} />
          </Field>
          <label htmlFor="d-on" className="flex cursor-pointer items-center justify-between gap-4 self-end rounded-xl border border-border p-3">
            <span className="text-[13.5px] font-medium">Answer calls to this number</span>
            <Switch id="d-on" checked={enabled} onCheckedChange={setEnabled} />
          </label>
        </div>
      </form>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------------------------
// Failover order
// ---------------------------------------------------------------------------------------------

/** Which trunks outgoing calls fall back to, in order, when the default one can't place the call. */
function FailoverCard({ tid, isAdmin, trunks }: { tid: string; isAdmin: boolean; trunks: Trunk[] }) {
  const qc = useQueryClient();
  const feed = useTrunkMonitor(tid);
  const primary = trunks.find((t) => t.is_default_outbound);
  const saved = useMemo(
    () => trunks.filter((t) => !t.is_default_outbound && t.failover_order != null).sort((a, b) => a.failover_order! - b.failover_order!).map((t) => t.id),
    [trunks],
  );
  const [order, setOrder] = useState<string[]>(saved);
  useEffect(() => setOrder(saved), [saved]);
  const dirty = order.join() !== saved.join();
  const byId = new Map(trunks.map((t) => [t.id, t]));
  const spare = trunks.filter((t) => !t.is_default_outbound && !order.includes(t.id));
  const save = useMutation({
    mutationFn: () => api<Page<Trunk>>(`/tenants/${tid}/trunks-failover`, { method: "PUT", body: { trunk_ids: order } }),
    onSuccess: (r) => { qc.setQueryData(["trunks", tid], r); toast.success(order.length ? "Fallback order saved" : "No fallback trunks now"); },
    onError: (e) => toast.error(errorText(e)),
  });
  const move = (i: number, d: -1 | 1) => setOrder((o) => { const n = [...o]; [n[i], n[i + d]] = [n[i + d]!, n[i]!]; return n; });

  const Row = ({ n, t, children }: { n: ReactNode; t: Trunk; children?: ReactNode }) => {
    const s = feed.read(t);
    return (
      <li className="flex items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-muted text-[12px] font-semibold">{n}</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13.5px] font-medium">{t.name}</span>
          <span className="flex items-center gap-1.5 text-[12px] text-muted-fg"><span className={cn("h-1.5 w-1.5 rounded-full", s.dot)} />{s.label}</span>
        </span>
        {children}
      </li>
    );
  };

  return (
    <Card className="mt-6 p-5">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-[14px] font-semibold">If a call can't go out</h3>
          <p className="text-[12.5px] text-muted-fg">Outgoing calls use the default trunk. If it is down, busy or full, the next trunk in this list is tried.</p>
        </div>
        {isAdmin && dirty && (
          <div className="flex gap-2">
            <Button size="sm" variant="ghost" onClick={() => setOrder(saved)}>Undo</Button>
            <Button size="sm" loading={save.isPending} onClick={() => save.mutate()}>Save order</Button>
          </div>
        )}
      </div>
      <ol className="mt-4 space-y-2">
        {primary ? <Row n={<Star className="h-3 w-3 text-primary" />} t={primary}><Badge tone="primary">Default</Badge></Row>
          : <li className="rounded-xl border border-dashed border-border px-3 py-2.5 text-[13px] text-muted-fg">No default trunk. Choose one with "Use for outgoing calls" on a trunk.</li>}
        {order.map((id, i) => {
          const t = byId.get(id);
          if (!t) return null;
          return (
            <Row key={id} n={i + 1} t={t}>
              {isAdmin && (
                <span className="flex shrink-0 items-center gap-0.5">
                  <Button size="iconSm" variant="ghost" aria-label={`Move ${t.name} up`} disabled={i === 0} onClick={() => move(i, -1)}><ArrowUp className="h-4 w-4" /></Button>
                  <Button size="iconSm" variant="ghost" aria-label={`Move ${t.name} down`} disabled={i === order.length - 1} onClick={() => move(i, 1)}><ArrowDown className="h-4 w-4" /></Button>
                  <Button size="iconSm" variant="ghost" aria-label={`Stop using ${t.name} as a fallback`} onClick={() => setOrder((o) => o.filter((x) => x !== id))}><X className="h-4 w-4" /></Button>
                </span>
              )}
            </Row>
          );
        })}
      </ol>
      {isAdmin && spare.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-2">
          {spare.map((t) => (
            <Button key={t.id} size="sm" variant="secondary" onClick={() => setOrder((o) => [...o, t.id])}><Plus className="h-3.5 w-3.5" />{t.name} as fallback</Button>
          ))}
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------------------------
// Dialling and emergency settings
// ---------------------------------------------------------------------------------------------

function DialingSettingsCard({ tid, isAdmin, q, trunks }: {
  tid: string; isAdmin: boolean; q: ReturnType<typeof useDialing>; trunks: Trunk[];
}) {
  if (q.isLoading) return <Skeleton className="h-96" />;
  if (q.error || !q.data) return <Card><EmptyState title="Dialling settings could not be loaded" description={errorText(q.error)} /></Card>;
  return <DialingForm key={q.data.updated_at ?? "new"} tid={tid} isAdmin={isAdmin} d={q.data} trunks={trunks} />;
}

function DialingForm({ tid, isAdmin, d, trunks }: { tid: string; isAdmin: boolean; d: DialingSettings; trunks: Trunk[] }) {
  const qc = useQueryClient();
  const guess = COUNTRIES.find((c) => c.code === d.country_code && (c.national || null) === (d.national_prefix || null) && c.intl === d.international_prefix);
  const [country, setCountry] = useState(d.country_code ? guess?.iso ?? "custom" : "");
  const [cc, setCc] = useState(d.country_code ?? "");
  const [nat, setNat] = useState(d.country_code ? d.national_prefix ?? "" : "0");
  const [intl, setIntl] = useState(d.international_prefix ?? "00");
  const [customSos, setCustomSos] = useState(d.emergency_numbers != null);
  const [sos, setSos] = useState<string[]>(d.emergency_numbers ?? []);
  const [sosDraft, setSosDraft] = useState("");
  const [sosTrunk, setSosTrunk] = useState(d.emergency_trunk_id ?? "auto");
  const [sosCid, setSosCid] = useState(d.emergency_caller_id ?? "");

  const dialing: Dialing = { country_code: cc || null, national_prefix: nat || null, international_prefix: intl || "00" };
  const standard = defaultEmergencyNumbers(cc || null);
  const example = cc ? toE164(`${nat}${cc === "971" ? "42345678" : "212345678"}`, dialing) : null;

  const pickCountry = (iso: string) => {
    setCountry(iso);
    const c = COUNTRIES.find((x) => x.iso === iso);
    if (c) { setCc(c.code); setNat(c.national); setIntl(c.intl); }
  };
  const addSos = () => {
    const v = sosDraft.replace(/\D/g, "");
    if (v.length >= 2 && !sos.includes(v)) setSos([...sos, v]);
    setSosDraft("");
  };

  const save = useMutation({
    mutationFn: () => api<DialingSettings>(`/tenants/${tid}/dialing`, {
      method: "PUT",
      body: {
        country_code: cc || null, national_prefix: nat || null, international_prefix: intl || "00",
        emergency_numbers: customSos ? sos : null, emergency_trunk_id: sosTrunk === "auto" ? null : sosTrunk,
        emergency_caller_id: sosCid.trim() || null,
      },
    }),
    onSuccess: (r) => { qc.setQueryData(["dialing", tid], r); toast.success("Dialling settings saved. The phone system uses them within a few seconds."); },
  });
  const err = save.error;
  const generic = err && !(err instanceof ApiError && err.errors.length) ? errorText(err) : null;
  const ro = !isAdmin;
  const countryOptions = [...COUNTRIES.map((c) => ({ value: c.iso, label: `${fromServer(c.name)} (+${c.code})` })), { value: "custom", label: "Other: enter the codes yourself" }];

  return (
    <form onSubmit={(e) => { e.preventDefault(); save.mutate(); }} className="grid gap-6 lg:grid-cols-[1fr_340px]">
      <div className="space-y-6">
        {generic && <p className="rounded-lg bg-danger/5 px-3 py-2 text-[13px] text-danger">{generic}</p>}
        <Card className="space-y-5 p-5">
          <Section title="Where you are" hint="Lets people type numbers the local way. Numbers are always stored and sent in full international form.">
            <Field label="Country" htmlFor="dl-country" error={fe(err, "country_code")}>
              {ro ? <p className="text-[13.5px]">{guess ? `${guess.name} (+${guess.code})` : cc ? `+${cc}` : "Not set"}</p>
                : <Select id="dl-country" value={country} onValueChange={pickCountry} options={countryOptions} placeholder="Choose your country" />}
            </Field>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Country code" htmlFor="dl-cc" error={fe(err, "country_code")}>
                <Input id="dl-cc" value={cc} disabled={ro || country !== "custom"} onChange={(e) => setCc(e.target.value.replace(/\D/g, "").slice(0, 3))} className="font-mono" inputMode="numeric" placeholder="971" />
              </Field>
              <Field label="Local prefix" htmlFor="dl-nat" error={fe(err, "national_prefix")} hint="Dialled before local numbers; empty if none">
                <Input id="dl-nat" value={nat} disabled={ro || country !== "custom"} onChange={(e) => setNat(e.target.value.replace(/\D/g, "").slice(0, 2))} className="font-mono" inputMode="numeric" placeholder="0" />
              </Field>
              <Field label="International prefix" htmlFor="dl-intl" error={fe(err, "international_prefix")} hint="Dialled before calls abroad">
                <Input id="dl-intl" value={intl} disabled={ro || country !== "custom"} onChange={(e) => setIntl(e.target.value.replace(/\D/g, "").slice(0, 4))} className="font-mono" inputMode="numeric" placeholder="00" />
              </Field>
            </div>
            {country && country !== "custom" && !ro && <p className="text-[12px] text-muted-fg">Filled in for {COUNTRIES.find((c) => c.iso === country)?.name}. Choose "Other" to change them.</p>}
          </Section>
        </Card>

        <Card className="space-y-5 p-5">
          <Section title="Emergency calls" hint="Calls to these numbers from any phone go out on the trunk you choose below.">
            <div className="grid gap-3 sm:grid-cols-2">
              <Choice active={!customSos} onClick={() => !ro && setCustomSos(false)} icon={<ShieldCheck className="h-4 w-4" />} title="Standard numbers" text={`${standard.join(", ")}${cc ? "" : " until you set a country"}`} />
              <Choice active={customSos} onClick={() => { if (ro) return; setCustomSos(true); if (!sos.length) setSos(standard); }} icon={<Siren className="h-4 w-4" />} title="Our own list" text="For sites with extra local numbers, like a building's security desk." />
            </div>
            {customSos && (
              <Field label="Emergency numbers" htmlFor="dl-sos" error={err instanceof ApiError ? err.errors.find((e) => e.field.startsWith("emergency_numbers"))?.message : undefined}>
                <div className="flex flex-wrap items-center gap-2 rounded-lg border border-input bg-card p-2">
                  {sos.map((n) => (
                    <span key={n} className="inline-flex items-center gap-1 rounded-md bg-danger/10 px-2 py-0.5 font-mono text-[13px] text-danger">
                      {n}
                      {!ro && <button type="button" aria-label={`Remove ${n}`} onClick={() => setSos(sos.filter((x) => x !== n))}><X className="h-3 w-3" /></button>}
                    </span>
                  ))}
                  {!ro && (
                    <input id="dl-sos" value={sosDraft} onChange={(e) => setSosDraft(e.target.value.replace(/\D/g, "").slice(0, 6))}
                      onKeyDown={(e) => { if (e.key === "Enter" || e.key === "," || e.key === " ") { e.preventDefault(); addSos(); } }} onBlur={addSos}
                      placeholder={sos.length ? "Add another" : "Type a number, press Enter"} inputMode="numeric" className="min-w-[140px] flex-1 bg-transparent px-1 font-mono text-[13px] outline-none" />
                  )}
                </div>
              </Field>
            )}
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Send emergency calls on" htmlFor="dl-trunk" error={fe(err, "emergency_trunk_id")} hint="Pick the trunk of the site's own carrier, so services see the right location.">
                {ro ? <p className="text-[13.5px]">{trunks.find((t) => t.id === sosTrunk)?.name ?? "Default trunk, then any connected one"}</p>
                  : <Select id="dl-trunk" value={sosTrunk} onValueChange={setSosTrunk} options={[{ value: "auto", label: "Default trunk, then any connected one" }, ...trunks.map((t) => ({ value: t.id, label: t.name }))]} />}
              </Field>
              <Field label="Emergency caller ID" htmlFor="dl-cid" error={fe(err, "emergency_caller_id")} hint="Optional. A number registered to this site's address, so a call-back reaches it.">
                {ro ? <p className="font-mono text-[13.5px]">{sosCid || "Same as other outgoing calls"}</p>
                  : <NumberInput id="dl-cid" value={sosCid} onChange={setSosCid} dialing={dialing} placeholder={cc ? `+${cc} …` : "+97142345678"} invalid={!!fe(err, "emergency_caller_id")} />}
              </Field>
            </div>
          </Section>
        </Card>

        {isAdmin && (
          <div className="flex justify-end gap-2">
            <Button type="submit" loading={save.isPending} disabled={!cc}>Save dialling settings</Button>
          </div>
        )}
      </div>

      <aside className="space-y-4">
        <Card className="p-5">
          <h3 className="flex items-center gap-2 text-[13.5px] font-semibold"><Globe2 className="h-4 w-4 text-primary" />How numbers are read</h3>
          {cc ? (
            <ul className="mt-3 space-y-2.5 text-[12.5px]">
              {example?.ok && <Example typed={`${nat}${cc === "971" ? "4 234 5678" : "21 234 5678"}`} saved={example.e164} />}
              <Example typed={`${intl} 44 20 7946 0000`} saved="+442079460000" />
              <Example typed="+44 20 7946 0000" saved="+442079460000" />
            </ul>
          ) : (
            <p className="mt-2 text-[12.5px] text-muted-fg">Until a country is set, numbers must start with + or 00 and the country code.</p>
          )}
        </Card>
        <Card className="p-5 text-[12.5px] text-muted-fg">
          <h3 className="mb-2 flex items-center gap-2 text-[13.5px] font-semibold text-fg"><Siren className="h-4 w-4 text-danger" />About emergency calls</h3>
          <p>Set the country first: the standard numbers depend on it.</p>
          <p className="mt-2">Test with your carrier's test number, not a live emergency line.</p>
        </Card>
      </aside>
    </form>
  );
}

function Example({ typed, saved }: { typed: string; saved: string }) {
  return (
    <li className="flex items-center justify-between gap-2">
      <span className="font-mono text-muted-fg">{typed}</span>
      <span className="text-muted-fg">→</span>
      <span className="font-mono font-medium">{saved}</span>
    </li>
  );
}
