import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  Cable, Hash, KeyRound, ListOrdered, MoreHorizontal, Pencil, Phone, PhoneIncoming, PhoneOutgoing, Plus, Search, ShieldCheck,
  Star, Trash2, Voicemail, Workflow,
} from "lucide-react";
import { api, ApiError, del, errorText, patch, post } from "@/lib/api";
import { rolesIn, useMe, useTenantId } from "@/lib/session";
import type { Extension, Page } from "@/lib/types";
import { svc, useServiceAvailable } from "@/lib/svc";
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

// ---- shapes (server/src/routes/trunks.ts, ADR 0014) ----
type TrunkState = "up" | "down" | "registering" | "failed" | "unknown";
interface Trunk {
  id: string; name: string; host: string; port: number; transport: "udp" | "tcp" | "tls"; auth_mode: "register" | "ip";
  username: string | null; register: boolean; inbound_cidrs: string[]; codecs: string[];
  caller_id_mode: "extension" | "trunk_number" | "passthrough"; caller_id_number: string | null;
  is_default_outbound: boolean; outbound_prefix: string | null; max_channels: number | null; enabled: boolean;
  has_password: boolean; status: { state: TrunkState; last_error: string | null; updated_at: string } | null; did_count: number;
  created_at: string; updated_at: string;
}
type TargetType = "extension" | "queue" | "ivr" | "voicemail";
interface Did {
  id: string; e164: string; trunk_id: string | null; trunk_name: string | null; target_type: TargetType; target_value: string;
  description: string | null; enabled: boolean; created_at: string; updated_at: string;
}
interface AcdQueue { id: string; name: string; display_name: string; number: string | null }
interface IvrFlow { id: string; name: string }

const STATE: Record<TrunkState | "pending" | "off" | "accepting", { label: string; tone: "success" | "neutral" | "warning" | "danger"; dot: string }> = {
  up: { label: "Connected", tone: "success", dot: "bg-success" },
  registering: { label: "Registering", tone: "warning", dot: "bg-warning animate-pulse" },
  down: { label: "Down", tone: "danger", dot: "bg-danger" },
  failed: { label: "Failed", tone: "danger", dot: "bg-danger" },
  unknown: { label: "Unknown", tone: "neutral", dot: "bg-muted-fg" },
  pending: { label: "Waiting for the phone system", tone: "neutral", dot: "bg-muted-fg" },
  // IP-authenticated trunks are not pinged, so the phone system reports them as unknown by design.
  accepting: { label: "Accepting calls from the carrier's addresses", tone: "success", dot: "bg-success/60" },
  off: { label: "Off", tone: "neutral", dot: "bg-muted-fg/60" },
};
const stateOf = (t: Trunk) => {
  if (!t.enabled) return "off";
  if (t.auth_mode === "ip" && (!t.status || t.status.state === "unknown")) return "accepting";
  return t.status?.state ?? "pending";
};

const CODECS = [
  { id: "PCMA", label: "G.711 A-law", hint: "Most carriers outside North America" },
  { id: "PCMU", label: "G.711 µ-law", hint: "North America and Japan" },
  { id: "G722", label: "G.722", hint: "HD voice, if the carrier offers it" },
  { id: "G729", label: "G.729", hint: "Low bandwidth" },
  { id: "OPUS", label: "Opus", hint: "Wideband, rarely on carrier trunks" },
];
const CALLER_ID = [
  { value: "trunk_number", label: "This trunk's number" },
  { value: "extension", label: "The caller's extension number" },
  { value: "passthrough", label: "Keep the call's own number (campaigns, forwarding)" },
];
const TARGET: Record<TargetType, { label: string; icon: typeof Phone }> = {
  extension: { label: "Extension", icon: Phone },
  queue: { label: "Queue", icon: ListOrdered },
  ivr: { label: "IVR flow", icon: Workflow },
  voicemail: { label: "Voicemail", icon: Voicemail },
};

/** Numbers are shown in E.164 as stored; grouping digits is country-specific and easy to get wrong. */
const showNumber = (e164: string) => e164;

export function TrunksPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const isAdmin = rolesIn(me).has("tenant_admin");
  const [tab, setTab] = useState<"trunks" | "numbers">("trunks");
  const trunks = useQuery({ queryKey: ["trunks", tid], queryFn: () => api<Page<Trunk>>(`/tenants/${tid}/trunks`), refetchInterval: 15_000 });
  const dids = useQuery({ queryKey: ["dids", tid], queryFn: () => api<Page<Did>>(`/tenants/${tid}/dids`) });
  const [editTrunk, setEditTrunk] = useState<{ trunk?: Trunk } | null>(null);
  const [editDid, setEditDid] = useState<{ did?: Did } | null>(null);

  const list = trunks.data?.items ?? [];
  const up = list.filter((t) => ["up", "accepting"].includes(stateOf(t))).length;
  const def = list.find((t) => t.is_default_outbound && t.enabled);

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <PageHeader
        title="Phone lines"
        description="Connect your carrier's SIP trunks, then choose where each of your phone numbers rings."
        actions={isAdmin && (tab === "trunks"
          ? <Button onClick={() => setEditTrunk({})}><Plus className="h-4 w-4" />Add trunk</Button>
          : <Button onClick={() => setEditDid({})} disabled={!list.length && !dids.data?.items.length}><Plus className="h-4 w-4" />Add number</Button>)}
      />

      <div className="mb-6 grid gap-3 sm:grid-cols-3">
        <Summary icon={<Cable className="h-4 w-4" />} label="Trunks connected" value={trunks.isLoading ? "–" : `${up} of ${list.filter((t) => t.enabled).length}`} />
        <Summary icon={<Hash className="h-4 w-4" />} label="Phone numbers" value={dids.isLoading ? "–" : String(dids.data?.items.length ?? 0)} />
        <Summary icon={<PhoneOutgoing className="h-4 w-4" />} label="Outgoing calls use" value={trunks.isLoading ? "–" : def?.name ?? "No default trunk"} muted={!def} />
      </div>

      <Tabs value={tab} onChange={setTab} tabs={[
        { id: "trunks", label: <><Cable className="h-3.5 w-3.5" />Trunks</> },
        { id: "numbers", label: <><PhoneIncoming className="h-3.5 w-3.5" />Numbers</> },
      ]} />

      {tab === "trunks"
        ? <TrunkList tid={tid} isAdmin={isAdmin} q={trunks} onEdit={(t) => setEditTrunk({ trunk: t })} onAdd={() => setEditTrunk({})} />
        : <NumberList tid={tid} isAdmin={isAdmin} q={dids} trunks={list} onEdit={(d) => setEditDid({ did: d })} onAdd={() => setEditDid({})} />}

      {editTrunk && <TrunkDialog tid={tid} trunk={editTrunk.trunk} onClose={() => setEditTrunk(null)} />}
      {editDid && <DidDialog tid={tid} did={editDid.did} trunks={list} onClose={() => setEditDid(null)} />}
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

function TrunkList({ tid, isAdmin, q, onEdit, onAdd }: {
  tid: string; isAdmin: boolean; q: ReturnType<typeof useQuery<Page<Trunk>>>; onEdit: (t: Trunk) => void; onAdd: () => void;
}) {
  const qc = useQueryClient();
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
          action={isAdmin && <Button onClick={onAdd}><Plus className="h-4 w-4" />Add trunk</Button>}
        />
      </Card>
    );
  }

  return (
    <>
      <div className="grid gap-4 md:grid-cols-2">
        {items.map((t) => {
          const s = STATE[stateOf(t)];
          return (
            <Card key={t.id} className={cn("flex flex-col p-5", !t.enabled && "opacity-70")} data-testid={`trunk-${t.name}`}>
              <div className="flex items-start gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary"><Cable className="h-5 w-5" /></div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-[15px] font-semibold">{t.name}</span>
                    {t.is_default_outbound && <Badge tone="primary"><Star className="h-3 w-3" />Default</Badge>}
                  </div>
                  <div className="truncate font-mono text-[12.5px] text-muted-fg">{t.host}:{t.port} · {t.transport.toUpperCase()}</div>
                </div>
                {isAdmin && <Switch checked={t.enabled} onCheckedChange={(v) => save.mutate({ t, body: { enabled: v } })} />}
              </div>

              <div className="mt-4 flex items-center gap-2 text-[13px]">
                <span className={cn("h-2 w-2 rounded-full", s.dot)} aria-hidden />
                <span className="min-w-0 truncate font-medium">{stateOf(t) === "accepting" ? `Accepting calls from ${t.inbound_cidrs.join(", ")}` : s.label}</span>
                {t.status && t.enabled && stateOf(t) !== "accepting" && <span className="shrink-0 text-muted-fg">· {relative(t.status.updated_at)}</span>}
              </div>
              {t.enabled && t.status?.last_error && t.status.state !== "up" && <p className="mt-1 line-clamp-2 text-[12px] text-danger">{t.status.last_error}</p>}

              <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-2.5 text-[12.5px]">
                <Fact label="Sign-in">
                  {t.auth_mode === "ip"
                    ? <span className="inline-flex items-center gap-1"><ShieldCheck className="h-3.5 w-3.5 text-muted-fg" />By IP address</span>
                    : <span className="inline-flex items-center gap-1"><KeyRound className="h-3.5 w-3.5 text-muted-fg" />{t.username}{t.register ? ", registers" : ""}</span>}
                </Fact>
                <Fact label="Caller ID">{t.caller_id_mode === "trunk_number" ? <span className="font-mono">{t.caller_id_number}</span> : t.caller_id_mode === "extension" ? "Caller's extension" : "Kept as is"}</Fact>
                <Fact label="Dial prefix">{t.outbound_prefix ? <span className="font-mono">{t.outbound_prefix}</span> : <span className="text-muted-fg">None</span>}</Fact>
                <Fact label="Channels">{t.max_channels ?? <span className="text-muted-fg">No limit</span>}</Fact>
              </dl>
              <div className="mt-3 flex flex-wrap gap-1">{t.codecs.map((c) => <Badge key={c}>{CODECS.find((x) => x.id === c)?.label ?? c}</Badge>)}</div>
              {t.auth_mode === "register" && !t.has_password && <p className="mt-3 text-[12px] text-warning">No password saved yet.</p>}

              <div className="mt-auto flex items-center gap-2 pt-4 text-[12px] text-muted-fg">
                <span className="flex-1">{t.did_count === 1 ? "1 number" : `${t.did_count} numbers`} on this trunk</span>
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

function TrunkDialog({ tid, trunk, onClose }: { tid: string; trunk?: Trunk; onClose: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState(() => ({
    name: trunk?.name ?? "",
    host: trunk?.host ?? "",
    port: String(trunk?.port ?? 5060),
    transport: trunk?.transport ?? "udp",
    auth_mode: trunk?.auth_mode ?? "register",
    username: trunk?.username ?? "",
    register: trunk?.register ?? true,
    cidrs: (trunk?.inbound_cidrs ?? []).join("\n"),
    codecs: trunk?.codecs ?? ["PCMA", "PCMU"],
    caller_id_mode: trunk?.caller_id_mode ?? "trunk_number",
    caller_id_number: trunk?.caller_id_number ?? "",
    is_default_outbound: trunk?.is_default_outbound ?? false,
    outbound_prefix: trunk?.outbound_prefix ?? "",
    max_channels: trunk?.max_channels ? String(trunk.max_channels) : "",
    enabled: trunk?.enabled ?? true,
  }));
  const [password, setPassword] = useState("");
  const [clearPassword, setClearPassword] = useState(false);
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((p) => ({ ...p, [k]: v }));

  const save = useMutation({
    mutationFn: () => {
      const body: Record<string, unknown> = {
        name: f.name.trim(), host: f.host.trim(), port: Number(f.port) || 5060, transport: f.transport, auth_mode: f.auth_mode,
        username: f.auth_mode === "register" ? f.username.trim() || null : null,
        register: f.auth_mode === "register" && f.register,
        inbound_cidrs: f.cidrs.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean),
        codecs: f.codecs, caller_id_mode: f.caller_id_mode,
        caller_id_number: f.caller_id_number.replace(/[\s()-]/g, "") || null,
        is_default_outbound: f.is_default_outbound, outbound_prefix: f.outbound_prefix.trim() || null,
        max_channels: f.max_channels ? Number(f.max_channels) : null, enabled: f.enabled,
      };
      if (f.auth_mode === "ip") body.password = null;
      else if (clearPassword) body.password = null;
      else if (password) body.password = password;
      return trunk ? patch<Trunk>(`/tenants/${tid}/trunks/${trunk.id}`, body) : post<Trunk>(`/tenants/${tid}/trunks`, body);
    },
    onSuccess: (r) => {
      toast.success(trunk ? `${r.name} saved` : `${r.name} added. The phone system connects it within a few seconds.`);
      qc.invalidateQueries({ queryKey: ["trunks", tid] });
      onClose();
    },
  });
  const err = save.error;
  const generic = err instanceof ApiError && !err.errors.length ? errorText(err) : err && !(err instanceof ApiError) ? errorText(err) : null;
  const cidrErr = err instanceof ApiError ? err.errors.find((e) => e.field.startsWith("inbound_cidrs"))?.message : undefined;
  const toggleCodec = (c: string) => set("codecs", f.codecs.includes(c) ? f.codecs.filter((x) => x !== c) : [...f.codecs, c]);

  function submit(e: FormEvent) {
    e.preventDefault();
    save.mutate();
  }

  return (
    <Dialog
      open
      wide
      onOpenChange={(v) => !v && onClose()}
      title={trunk ? `Edit ${trunk.name}` : "Add a SIP trunk"}
      description="Use the details from your carrier's welcome email or portal."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button type="submit" form="trunk-form" loading={save.isPending} disabled={!f.name.trim() || !f.host.trim() || !f.codecs.length}>{trunk ? "Save changes" : "Add trunk"}</Button></>}
    >
      <form id="trunk-form" onSubmit={submit} className="space-y-6">
        {generic && <p className="rounded-lg bg-danger/5 px-3 py-2 text-[13px] text-danger">{generic}</p>}

        <Section title="Carrier">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name" htmlFor="t-name" error={fe(err, "name")} hint="For you, e.g. the carrier and the site">
              <Input id="t-name" value={f.name} onChange={(e) => set("name", e.target.value)} placeholder="du main line" autoFocus />
            </Field>
            <Field label="SIP server" htmlFor="t-host" error={fe(err, "host")} hint="Host name or IPv4 address. IPv6 isn't supported yet.">
              <Input id="t-host" value={f.host} onChange={(e) => set("host", e.target.value.replace(/^sips?:/i, ""))} placeholder="sip.carrier.example" className="font-mono" />
            </Field>
            <Field label="Transport">
              <Segmented value={f.transport} onChange={(v) => { if (f.port === String(portFor(f.transport))) set("port", String(portFor(v))); set("transport", v); }}
                options={[{ value: "udp", label: "UDP" }, { value: "tcp", label: "TCP" }, { value: "tls", label: "TLS" }]} />
            </Field>
            <Field label="Port" htmlFor="t-port" error={fe(err, "port")}>
              <Input id="t-port" value={f.port} onChange={(e) => set("port", e.target.value.replace(/\D/g, "").slice(0, 5))} inputMode="numeric" className="w-28 font-mono" />
            </Field>
          </div>
        </Section>

        <Section title="How the carrier knows it's you">
          <div className="grid gap-3 sm:grid-cols-2">
            <Choice active={f.auth_mode === "register"} onClick={() => set("auth_mode", "register")} icon={<KeyRound className="h-4 w-4" />} title="Username and password" text="Most carriers. We sign in, and usually register so they can send calls to us." />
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
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Caller ID sent" htmlFor="t-cid">
              <Select id="t-cid" value={f.caller_id_mode} onValueChange={(v) => set("caller_id_mode", v as Trunk["caller_id_mode"])} options={CALLER_ID} />
            </Field>
            <Field label="Trunk number" htmlFor="t-cidnum" error={fe(err, "caller_id_number")} hint={f.caller_id_mode === "trunk_number" ? "In E.164, like +97142345678" : "Optional"}>
              <Input id="t-cidnum" value={f.caller_id_number} onChange={(e) => set("caller_id_number", e.target.value)} placeholder="+97142345678" className="font-mono" inputMode="tel" />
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
            {CODECS.map((c) => {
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
  const exts = useQuery({ queryKey: ["extensions", tid], queryFn: () => api<Page<Extension>>(`/tenants/${tid}/extensions`) });
  const queues = useQuery({ queryKey: ["acd", tid, "queues"], enabled: acd, queryFn: () => svc<Page<AcdQueue>>("acd", `tenants/${tid}/queues?limit=200`) });
  const flows = useQuery({ queryKey: ["ivr", tid, "flows"], enabled: ivr, queryFn: () => svc<Page<IvrFlow>>("ivr-studio", `tenants/${tid}/ivr/flows?limit=200`) });
  return {
    extensions: (exts.data?.items ?? []).map((e) => ({ value: e.extension, label: `${e.extension} · ${e.display_name ?? "No name"}` })),
    queues: queues.data ? queues.data.items.filter((q) => q.number).map((q) => ({ value: q.number!, label: `${q.number} · ${q.display_name || q.name}` })) : null,
    flows: flows.data ? flows.data.items.map((f) => ({ value: f.id, label: f.name })) : null,
  };
}

function targetText(d: Pick<Did, "target_type" | "target_value">, t: ReturnType<typeof useTargets>) {
  const list = d.target_type === "queue" ? t.queues : d.target_type === "ivr" ? t.flows : t.extensions;
  const hit = list?.find((o) => o.value === d.target_value)?.label;
  if (d.target_type === "ivr") return hit ?? `Flow ${d.target_value.slice(0, 8)}`;
  return hit ?? d.target_value;
}

function NumberList({ tid, isAdmin, q, trunks, onEdit, onAdd }: {
  tid: string; isAdmin: boolean; q: ReturnType<typeof useQuery<Page<Did>>>; trunks: Trunk[]; onEdit: (d: Did) => void; onAdd: () => void;
}) {
  const qc = useQueryClient();
  const targets = useTargets(tid);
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
                </Td>
                <Td>
                  <span className="inline-flex items-center gap-2">
                    <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/10 text-primary"><T.icon className="h-3.5 w-3.5" /></span>
                    <span><span className="block text-[12px] text-muted-fg">{T.label}</span><span className="block">{targetText(d, targets)}</span></span>
                  </span>
                </Td>
                <Td>{d.trunk_name ?? <span className="text-muted-fg">Any trunk</span>}</Td>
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

function DidDialog({ tid, did, trunks, onClose }: { tid: string; did?: Did; trunks: Trunk[]; onClose: () => void }) {
  const qc = useQueryClient();
  const targets = useTargets(tid);
  const [e164, setE164] = useState(did?.e164 ?? "+");
  const [description, setDescription] = useState(did?.description ?? "");
  const [trunk, setTrunk] = useState(did?.trunk_id ?? (trunks.length === 1 ? trunks[0]!.id : "any"));
  const [type, setType] = useState<TargetType>(did?.target_type ?? "extension");
  const [value, setValue] = useState(did?.target_value ?? "");
  const [enabled, setEnabled] = useState(did?.enabled ?? true);
  const options = type === "queue" ? targets.queues : type === "ivr" ? targets.flows : targets.extensions;

  useEffect(() => {
    if (did && type === did.target_type) setValue(did.target_value);
    else setValue("");
  }, [type]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = useMutation({
    mutationFn: () => {
      const body = {
        e164: e164.replace(/[\s()-]/g, ""), description: description.trim() || null, trunk_id: trunk === "any" ? null : trunk,
        target_type: type, target_value: value.trim(), enabled,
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
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button type="submit" form="did-form" loading={save.isPending} disabled={e164.length < 8 || !value.trim()}>{did ? "Save changes" : "Add number"}</Button></>}
    >
      <form id="did-form" onSubmit={(e) => { e.preventDefault(); save.mutate(); }} className="space-y-5">
        {generic && <p className="rounded-lg bg-danger/5 px-3 py-2 text-[13px] text-danger">{generic}</p>}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Number" htmlFor="d-num" error={fe(err, "e164")} hint="International format, starting with + and the country code">
            <Input id="d-num" value={e164} onChange={(e) => setE164("+" + e.target.value.replace(/[^\d]/g, "").slice(0, 15))} className="font-mono" inputMode="tel" autoFocus={!did} />
          </Field>
          <Field label="Label" htmlFor="d-desc" error={fe(err, "description")} hint="Optional, e.g. Sales hotline">
            <Input id="d-desc" value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
        </div>

        <Field label="Rings">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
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
            <Select id="d-target" value={value} onValueChange={setValue} options={options} placeholder={`Choose ${type === "ivr" ? "a flow" : type === "queue" ? "a queue" : "an extension"}`} />
          ) : options && !options.length ? (
            <p className="rounded-lg border border-dashed border-border px-3 py-2 text-[13px] text-muted-fg">
              {type === "queue" ? "No queues with a number yet. Give a queue a number on the Queues page." : type === "ivr" ? "No IVR flows yet. Build one in the IVR builder." : "No extensions yet. Create one on the Extensions page."}
            </p>
          ) : (
            <Input id="d-target" value={value} onChange={(e) => setValue(e.target.value)} className="font-mono" />
          )}
        </Field>

        {type === "ivr" && <p className="rounded-lg bg-warning/10 px-3 py-2 text-[12.5px] text-warning">The phone system can't send numbers to IVR flows yet; calls to it won't get through until it can. Use a queue or extension for live numbers for now.</p>}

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
