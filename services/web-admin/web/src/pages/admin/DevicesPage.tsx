import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  Ban, Check, Eye, FileCode2, KeyRound, Link2, MoreHorizontal, Pencil, Plus, Radar, RefreshCw, Router, Settings2, Smartphone, Timer, Trash2, X,
} from "lucide-react";
import { api, errorText } from "@/lib/api";
import { rolesIn, useMe, useTenantId } from "@/lib/session";
import type { Extension, Page } from "@/lib/types";
import { svc, ServiceGate, useServiceAvailable } from "@/lib/svc";
import { dateTime, relative } from "@/lib/format";
import { cn } from "@/lib/cn";
import { ConfirmDelete, TableCard, Tabs, fe } from "@/components/admin";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tip } from "@/components/ui/tooltip";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { CopyField, EmptyState, PageHeader, Skeleton, Table, Td, Th } from "@/components/ui/misc";

// ---- device-provisioning shapes (services/device-provisioning/openapi.yaml) ----
type KeyType = "none" | "line" | "blf" | "speed_dial" | "park_slot" | "park" | "voicemail" | "dnd" | "pickup" | "intercom" | "feature_code" | "xml_app";
interface Model {
  id: string; vendor: "yealink" | "poly" | "cisco"; name: string; max_lines: number; line_keys: number;
  panel: { columns: number[]; pages: number; screen_color?: boolean; touch?: boolean; note?: string };
  expansion?: { name: string; max_modules: number; keys: number }; key_types: KeyType[]; device_cert: boolean; verified: boolean;
}
interface Line { extension: string; label?: string }
interface Key { module?: number; index: number; type: KeyType; value?: string; label?: string; line?: number }
interface Device {
  id: string; mac: string; model: string; vendor: string; label: string; profile_id: string; lines: Line[]; keys: Key[];
  state: "pending" | "bound" | "disabled"; auto_bind_until?: string; bound_at?: string; bind_method?: string;
  config_pending?: boolean; firmware_target?: string; firmware_current?: boolean; resync_deferred?: boolean;
  last_seen_at?: string; last_seen_ip?: string; last_seen_user_agent?: string; last_seen_firmware?: string; created_at: string;
}
interface DeviceResult extends Device { rotated_extensions?: string[] }
interface Settings {
  language?: string; timezone?: string; ntp_server?: string; codecs?: string[]; voice_vlan?: { id?: number; priority?: number };
  lldp?: boolean; cdp?: boolean; dot1x?: { enabled?: boolean }; wallpaper_url?: string; sip_transport?: "tls" | "tcp" | "udp";
  srtp?: "required" | "optional" | "off"; resync_hours?: number; [k: string]: unknown;
}
interface Profile { id: string; name: string; is_default: boolean; settings: Settings; updated_at: string }
interface Site { id: string; kind: string; label: string; expires_at: string | null }
interface Discovered { mac: string; vendor: string; model: string; user_agent: string; ip: string; first_seen: string; last_seen: string }

const KEY_TYPE: Record<KeyType, { label: string; value?: string; placeholder?: string }> = {
  none: { label: "Empty" },
  line: { label: "Line", value: "Line number" },
  blf: { label: "Busy lamp (BLF)", value: "Extension", placeholder: "1002" },
  speed_dial: { label: "Speed dial", value: "Number", placeholder: "+97142345678" },
  park_slot: { label: "Park slot", value: "Slot", placeholder: "701" },
  park: { label: "Park call", value: "Park code", placeholder: "*70" },
  voicemail: { label: "Voicemail", value: "Voicemail code", placeholder: "*97" },
  dnd: { label: "Do not disturb" },
  pickup: { label: "Call pickup", value: "Extension", placeholder: "1002" },
  intercom: { label: "Intercom", value: "Extension", placeholder: "1002" },
  feature_code: { label: "Feature code", value: "Code", placeholder: "*45" },
  xml_app: { label: "XML app", value: "HTTPS URL", placeholder: "https://" },
};
const EXT_KEYS: KeyType[] = ["blf", "pickup", "intercom"];
const VENDOR: Record<string, string> = { yealink: "Yealink", poly: "Poly", cisco: "Cisco" };
const STATE: Record<Device["state"], { label: string; tone: "success" | "warning" | "neutral" }> = {
  bound: { label: "Active", tone: "success" },
  pending: { label: "Waiting to activate", tone: "warning" },
  disabled: { label: "Disabled", tone: "neutral" },
};

const fmtMac = (m: string) => m.replace(/[^0-9a-f]/gi, "").toUpperCase().replace(/(..)(?=.)/g, "$1:");
const base = (tid: string) => `tenants/${tid}`;

function useModels() {
  return useQuery({ queryKey: ["dp", "models"], queryFn: () => svc<{ items: Model[] }>("device-provisioning", "phone-models"), staleTime: 10 * 60_000 });
}
function useExtensions(tid: string) {
  return useQuery({ queryKey: ["extensions", tid, "all"], queryFn: () => api<Page<Extension>>(`/tenants/${tid}/extensions?limit=200`) });
}
function useProfiles(tid: string) {
  return useQuery({ queryKey: ["dp", tid, "profiles"], queryFn: () => svc<{ items: Profile[] }>("device-provisioning", `${base(tid)}/profiles`) });
}

type Tab = "phones" | "discovered" | "profiles" | "sites";

export function DevicesPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const canEdit = rolesIn(me).has("tenant_admin");
  const available = useServiceAvailable("device-provisioning");
  const [tab, setTab] = useState<Tab>("phones");
  const [editing, setEditing] = useState<{ device?: Device; mac?: string; model?: string } | null>(null);
  const discovered = useQuery({
    queryKey: ["dp", tid, "discovered"],
    queryFn: () => svc<{ items: Discovered[] }>("device-provisioning", `${base(tid)}/discovered-phones`),
    refetchInterval: 30_000,
    enabled: available,
  });
  const found = discovered.data?.items.length ?? 0;

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <PageHeader
        title="Desk phones"
        description="Yealink, Poly and Cisco phones that set themselves up: assign a phone to an extension, design its keys, and it fetches its settings securely when plugged in."
        actions={canEdit && available && <Button onClick={() => setEditing({})}><Plus className="h-4 w-4" />Add phone</Button>}
      />
      <ServiceGate service="device-provisioning">
        <Tabs
          value={tab}
          onChange={setTab}
          tabs={[
            { id: "phones", label: "Phones" },
            { id: "discovered", label: <>Discovered{found > 0 && <span className="rounded bg-warning/15 px-1.5 text-[11px] tabular text-warning">{found}</span>}</> },
            { id: "profiles", label: "Settings profiles" },
            { id: "sites", label: "Zero-touch links" },
          ]}
        />
        {tab === "phones" && <PhonesTab tid={tid} canEdit={canEdit} onEdit={(d) => setEditing({ device: d })} onAdd={() => setEditing({})} />}
        {tab === "discovered" && <DiscoveredTab loading={discovered.isLoading} items={discovered.data?.items ?? []} canEdit={canEdit} onAssign={(d) => setEditing({ mac: d.mac, model: d.model })} onSites={() => setTab("sites")} />}
        {tab === "profiles" && <ProfilesTab tid={tid} canEdit={canEdit} />}
        {tab === "sites" && <SitesTab tid={tid} canEdit={canEdit} />}
        {editing && <PhoneDialog tid={tid} device={editing.device} mac={editing.mac} modelHint={editing.model} onClose={() => setEditing(null)} />}
      </ServiceGate>
    </div>
  );
}

// ---------------------------------------------------------------- Phones

function PhonesTab({ tid, canEdit, onEdit, onAdd }: { tid: string; canEdit: boolean; onEdit: (d: Device) => void; onAdd: () => void }) {
  const qc = useQueryClient();
  const [q, setQ] = useState("");
  const devices = useQuery({
    queryKey: ["dp", tid, "devices", q],
    queryFn: () => svc<Page<Device>>("device-provisioning", `${base(tid)}/devices?limit=200${q ? `&q=${encodeURIComponent(q)}` : ""}`),
    refetchInterval: 30_000,
  });
  const models = useModels();
  const modelName = (id: string) => models.data?.items.find((m) => m.id === id)?.name ?? id;
  const [activation, setActivation] = useState<{ device: Device; result?: ActivationResult } | null>(null);
  const [preview, setPreview] = useState<Device | null>(null);
  const [reveal, setReveal] = useState<Device | null>(null);
  const [deleting, setDeleting] = useState<Device | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["dp", tid, "devices"] });
  const path = (d: Device, p = "") => `${base(tid)}/devices/${d.id}${p}`;

  const resync = useMutation({
    mutationFn: (d: Device) => svc<{ sent: boolean; deferred: boolean }>("device-provisioning", path(d, "/resync"), { method: "POST", body: {} }),
    onSuccess: (r) => toast.success(r.deferred ? "The phone is in a call; it will update when the call ends." : "The phone was asked to update its settings."),
    onError: (e) => toast.error(errorText(e)),
  });
  const zeroTouch = useMutation({
    mutationFn: ({ d, hours }: { d: Device; hours: number }) => svc("device-provisioning", path(d, "/zero-touch"), { method: "POST", body: { hours } }),
    onSuccess: (_r, v) => { toast.success(v.hours ? `For the next ${v.hours} hours this phone can set itself up from a zero-touch link.` : "Zero-touch window closed."); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const toggle = useMutation({
    mutationFn: (d: Device) => svc("device-provisioning", path(d), { method: "PATCH", body: { disabled: d.state !== "disabled" } }),
    onSuccess: refresh,
    onError: (e) => toast.error(errorText(e)),
  });
  const remove = useMutation({
    mutationFn: (d: Device) => svc("device-provisioning", path(d), { method: "DELETE" }),
    onSuccess: () => { toast.success("Phone removed"); setDeleting(null); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const items = devices.data?.items ?? [];

  return (
    <>
      <TableCard
        loading={devices.isLoading}
        toolbar={
          <form className="flex w-full max-w-sm gap-2" onSubmit={(e) => { e.preventDefault(); setQ(String(new FormData(e.currentTarget).get("q") ?? "").trim()); }}>
            <Input name="q" placeholder="Search MAC, name or extension" aria-label="Search phones" />
            <Button type="submit" variant="secondary">Search</Button>
          </form>
        }
        empty={items.length === 0 ? (
          <EmptyState
            icon={<Smartphone />}
            title={q ? "No phones match" : "No desk phones yet"}
            description={q ? undefined : "Add a phone by its MAC address (on the sticker under the phone), or plug phones in with a zero-touch link and assign them from Discovered."}
            action={!q && canEdit ? <Button onClick={onAdd}><Plus className="h-4 w-4" />Add phone</Button> : undefined}
          />
        ) : null}
      >
        <Table>
          <thead><tr><Th>Phone</Th><Th>Model</Th><Th>Extensions</Th><Th>Status</Th><Th>Last seen</Th><Th className="w-px" /></tr></thead>
          <tbody>
            {items.map((d) => {
              const st = STATE[d.state];
              const windowOpen = d.auto_bind_until && new Date(d.auto_bind_until) > new Date();
              return (
                <tr key={d.id} className="hover:bg-subtle/60">
                  <Td>
                    <div className="font-medium">{d.label || "Unnamed phone"}</div>
                    <div className="font-mono text-[12px] text-muted-fg">{fmtMac(d.mac)}</div>
                  </Td>
                  <Td>{modelName(d.model)}</Td>
                  <Td>
                    <div className="flex flex-wrap gap-1">
                      {d.lines.map((l) => <span key={l.extension} className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[12px]">{l.extension}</span>)}
                    </div>
                  </Td>
                  <Td>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone={st.tone}>{st.label}</Badge>
                      {windowOpen && <Tip label={`Open until ${dateTime(d.auto_bind_until!)}`}><span><Badge tone="info"><Timer className="h-3 w-3" />Zero-touch open</Badge></span></Tip>}
                      {d.state === "bound" && d.config_pending && <Tip label={d.resync_deferred ? "Waiting for the call to end" : "The phone has not picked up the latest settings yet"}><span><Badge tone="warning"><RefreshCw className="h-3 w-3" />Update pending</Badge></span></Tip>}
                      {d.state === "bound" && d.firmware_target && d.firmware_current === false && <Badge tone="info">Firmware update</Badge>}
                    </div>
                  </Td>
                  <Td className="text-[12.5px]">
                    {d.last_seen_at ? (
                      <Tip label={d.last_seen_user_agent ?? ""}>
                        <span>
                          <span className="block">{relative(d.last_seen_at)}</span>
                          <span className="block font-mono text-[11.5px] text-muted-fg">{d.last_seen_ip}{d.last_seen_firmware ? ` · ${d.last_seen_firmware}` : ""}</span>
                        </span>
                      </Tip>
                    ) : <span className="text-muted-fg">Never</span>}
                  </Td>
                  <Td>
                    {canEdit && (
                      <Menu>
                        <MenuTrigger asChild>
                          <Button variant="ghost" size="iconSm" aria-label={`Actions for ${d.label || d.mac}`}><MoreHorizontal className="h-4 w-4" /></Button>
                        </MenuTrigger>
                        <MenuContent>
                          <MenuItem icon={<Pencil />} onSelect={() => onEdit(d)}>Edit lines and keys</MenuItem>
                          <MenuItem icon={<Link2 />} onSelect={() => setActivation({ device: d })}>{d.state === "bound" ? "Re-activate…" : "Get activation link"}</MenuItem>
                          {d.state !== "bound" && (windowOpen
                            ? <MenuItem icon={<Timer />} onSelect={() => zeroTouch.mutate({ d, hours: 0 })}>Close zero-touch window</MenuItem>
                            : <MenuItem icon={<Timer />} onSelect={() => zeroTouch.mutate({ d, hours: 24 })}>Allow zero-touch for 24 hours</MenuItem>)}
                          {d.state === "bound" && <MenuItem icon={<RefreshCw />} onSelect={() => resync.mutate(d)}>Update settings now</MenuItem>}
                          <MenuItem icon={<FileCode2 />} onSelect={() => setPreview(d)}>Preview config</MenuItem>
                          {d.state === "bound" && <MenuItem icon={<KeyRound />} onSelect={() => setReveal(d)}>Phone admin password…</MenuItem>}
                          <MenuSeparator />
                          <MenuItem icon={d.state === "disabled" ? <Check /> : <Ban />} onSelect={() => toggle.mutate(d)}>{d.state === "disabled" ? "Enable" : "Disable"}</MenuItem>
                          <MenuItem icon={<Trash2 />} danger onSelect={() => setDeleting(d)}>Remove</MenuItem>
                        </MenuContent>
                      </Menu>
                    )}
                  </Td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      </TableCard>
      {activation && <ActivationDialog tid={tid} device={activation.device} onClose={() => { setActivation(null); refresh(); }} />}
      {preview && <PreviewDialog tid={tid} device={preview} onClose={() => setPreview(null)} />}
      {reveal && <RevealDialog tid={tid} device={reveal} onClose={() => setReveal(null)} />}
      <ConfirmDelete
        open={!!deleting}
        title={`Remove ${deleting?.label || (deleting ? fmtMac(deleting.mac) : "")}?`}
        description="The phone's settings link and credentials stop working at once. Its extensions are not deleted."
        action="Remove"
        busy={remove.isPending}
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting)}
      />
    </>
  );
}

interface ActivationResult { https_url: string; http_url: string; expires_at: string; note?: string }

function ActivationDialog({ tid, device, onClose }: { tid: string; device: Device; onClose: () => void }) {
  const [hours, setHours] = useState("72");
  const create = useMutation({
    mutationFn: () => svc<ActivationResult>("device-provisioning", `${base(tid)}/devices/${device.id}/activation`, { method: "POST", body: { reset: device.state === "bound", expires_hours: Number(hours) } }),
  });
  const r = create.data;
  return (
    <Dialog
      open
      wide
      onOpenChange={(v) => !v && onClose()}
      title={device.state === "bound" ? "Re-activate this phone" : "Activation link"}
      description={r ? "Shown once. Enter it on the phone's web page (Settings, Auto provision, Server URL) or in your phone vendor's redirect service." : `A one-time link that lets ${device.label || fmtMac(device.mac)} fetch its settings.`}
      footer={r ? <Button onClick={onClose}>Done</Button> : <><Button variant="secondary" onClick={onClose}>Cancel</Button><Button variant={device.state === "bound" ? "danger" : "primary"} loading={create.isPending} onClick={() => create.mutate()}>{device.state === "bound" ? "Revoke and create link" : "Create link"}</Button></>}
    >
      {r ? (
        <div className="space-y-3">
          <CopyField label="HTTPS link (phones that trust the appliance)" value={r.https_url} />
          <CopyField label="HTTP link (factory-new phones; no secrets on it)" value={r.http_url} />
          <p className="text-[12.5px] text-muted-fg">Valid until {dateTime(r.expires_at)}.{r.note ? ` ${r.note}` : ""}</p>
        </div>
      ) : (
        <div className="space-y-4">
          {device.state === "bound" && (
            <p className="rounded-lg bg-danger/10 px-3 py-2 text-[13px] text-danger">The phone's current credentials and certificate are revoked first. It stops getting updates until it is activated again with the new link.</p>
          )}
          {create.error && <p className="rounded-lg bg-danger/10 px-3 py-2 text-[13px] text-danger">{errorText(create.error)}</p>}
          <Field label="Link valid for">
            <Select value={hours} onValueChange={setHours} options={[{ value: "24", label: "1 day" }, { value: "72", label: "3 days" }, { value: "168", label: "1 week" }, { value: "336", label: "2 weeks" }]} />
          </Field>
        </div>
      )}
    </Dialog>
  );
}

function PreviewDialog({ tid, device, onClose }: { tid: string; device: Device; onClose: () => void }) {
  const files = useQuery({
    queryKey: ["dp", tid, "preview", device.id],
    queryFn: () => svc<{ files: Array<{ name: string; content_type: string; body: string }> }>("device-provisioning", `${base(tid)}/devices/${device.id}/config/preview`),
  });
  const [i, setI] = useState(0);
  const list = files.data?.files ?? [];
  return (
    <Dialog open wide onOpenChange={(v) => !v && onClose()} title={`Config for ${device.label || fmtMac(device.mac)}`} description="Exactly what the phone receives, with every password and key replaced by ********.">
      {files.isLoading ? <Skeleton className="h-64" /> : files.error ? <p className="text-[13px] text-danger">{errorText(files.error)}</p> : (
        <div className="space-y-2">
          {list.length > 1 && (
            <div className="flex flex-wrap gap-1.5">
              {list.map((f, j) => (
                <button key={f.name} type="button" onClick={() => setI(j)} className={cn("rounded-md px-2 py-1 font-mono text-[12px]", i === j ? "bg-primary/10 text-primary" : "bg-muted text-muted-fg hover:text-fg")}>{f.name}</button>
              ))}
            </div>
          )}
          <pre className="max-h-[55vh] overflow-auto rounded-lg border border-border bg-subtle p-3 font-mono text-[11.5px] leading-relaxed scroll-thin">{list[i]?.body ?? ""}</pre>
        </div>
      )}
    </Dialog>
  );
}

function RevealDialog({ tid, device, onClose }: { tid: string; device: Device; onClose: () => void }) {
  const reveal = useMutation({
    mutationFn: () => svc<{ admin_user: string; admin_password: string }>("device-provisioning", `${base(tid)}/devices/${device.id}/admin-password/reveal`, { method: "POST", body: {} }),
  });
  const r = reveal.data;
  return (
    <Dialog
      open
      onOpenChange={(v) => !v && onClose()}
      title="Phone admin password"
      description="Each phone has its own password for its web page. Showing it is recorded in the audit trail."
      footer={r ? <Button onClick={onClose}>Done</Button> : <><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={reveal.isPending} onClick={() => reveal.mutate()}><Eye className="h-4 w-4" />Show password</Button></>}
    >
      {reveal.error && <p className="rounded-lg bg-danger/10 px-3 py-2 text-[13px] text-danger">{errorText(reveal.error)}</p>}
      {r && (
        <div className="space-y-3">
          <CopyField label="User" value={r.admin_user} />
          <CopyField label="Password" value={r.admin_password} secret />
          {device.last_seen_ip && <p className="text-[12.5px] text-muted-fg">The phone's web page: <span className="font-mono">https://{device.last_seen_ip}</span></p>}
        </div>
      )}
    </Dialog>
  );
}

// ---------------------------------------------------------------- Add / edit phone, with the key designer

function guessModel(models: Model[], hint?: string) {
  if (!hint) return "";
  const h = hint.toLowerCase().replace(/[^a-z0-9]/g, "");
  return models.find((m) => m.id.replace(/[^a-z0-9]/g, "").endsWith(h) || m.name.toLowerCase().replace(/[^a-z0-9]/g, "").endsWith(h))?.id ?? "";
}

function PhoneDialog({ tid, device, mac: macHint, modelHint, onClose }: { tid: string; device?: Device; mac?: string; modelHint?: string; onClose: () => void }) {
  const qc = useQueryClient();
  const models = useModels();
  const exts = useExtensions(tid);
  const profiles = useProfiles(tid);
  const [mac, setMac] = useState(device ? fmtMac(device.mac) : macHint ? fmtMac(macHint) : "");
  const [modelId, setModelId] = useState(device?.model ?? "");
  const [label, setLabel] = useState(device?.label ?? "");
  const [profileId, setProfileId] = useState(device?.profile_id ?? "");
  const [lines, setLines] = useState<Line[]>(device?.lines.length ? device.lines : [{ extension: "" }]);
  const [keys, setKeys] = useState<Key[]>(device?.keys ?? []);
  useEffect(() => {
    if (!modelId && models.data) setModelId(guessModel(models.data.items, modelHint));
  }, [models.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const model = models.data?.items.find((m) => m.id === modelId);
  const extList = exts.data?.items ?? [];

  const save = useMutation({
    mutationFn: () => {
      const body = {
        model: modelId,
        label,
        profile_id: profileId,
        lines: lines.filter((l) => l.extension).map((l) => ({ extension: l.extension, ...(l.label ? { label: l.label } : {}) })),
        keys: keys.filter((k) => k.type !== "none"),
      };
      return device
        ? svc<DeviceResult>("device-provisioning", `${base(tid)}/devices/${device.id}`, { method: "PATCH", body })
        : svc<DeviceResult>("device-provisioning", `${base(tid)}/devices`, { method: "POST", body: { ...body, mac: mac.replace(/[^0-9a-f]/gi, "").toLowerCase() } });
    },
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["dp", tid] });
      if (r.rotated_extensions?.length) toast.warning(`Extension ${r.rotated_extensions.join(", ")} got a new SIP password for this phone. Softphones on it need the new password.`);
      toast.success(device ? (device.state === "bound" ? "Saved. The phone will update shortly." : "Saved") : "Phone added. Get its activation link from the phone's menu, or let it set itself up from a zero-touch link.");
      onClose();
    },
  });
  const err = save.error;
  const lineErr = lines.map((_, i) => fe(err, `lines[${i}].extension`));

  return (
    <Dialog
      open
      wide
      onOpenChange={(v) => !v && onClose()}
      title={device ? `Edit ${device.label || fmtMac(device.mac)}` : "Add a desk phone"}
      description={device ? "Changes reach the phone automatically; a phone in a call updates when the call ends." : "The phone sets itself up once activated. Nothing is sent to it until then."}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button form="phone-form" type="submit" loading={save.isPending} disabled={!modelId}>{device ? "Save" : "Add phone"}</Button></>}
    >
      <form id="phone-form" className="space-y-5" onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate(); }}>
        {err && !fe(err, "mac") && !fe(err, "model") && !lineErr.some(Boolean) && !/keys/.test(JSON.stringify((err as { errors?: unknown }).errors ?? "")) && (
          <p className="rounded-lg bg-danger/10 px-3 py-2 text-[13px] text-danger">{errorText(err)}</p>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="MAC address" hint={device ? "Can't be changed." : "On the sticker under the phone."} error={fe(err, "mac")}>
            <Input value={mac} onChange={(e) => setMac(fmtMac(e.target.value.slice(0, 17)))} disabled={!!device} placeholder="80:5E:C0:12:34:56" className="font-mono" required autoFocus={!device && !macHint} />
          </Field>
          <Field label="Model" error={fe(err, "model")} hint={model && !model.verified ? "Not yet tested on a real phone of this model." : undefined}>
            <Select
              value={modelId}
              onValueChange={(v) => { setModelId(v); setKeys([]); }}
              placeholder={models.isLoading ? "Loading…" : "Choose a model"}
              options={(models.data?.items ?? []).map((m) => ({ value: m.id, label: m.name }))}
            />
          </Field>
          <Field label="Name" hint="Where the phone is, or who uses it." error={fe(err, "label")}>
            <Input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={64} placeholder="Reception desk" />
          </Field>
          <Field label="Settings profile">
            <Select value={profileId || "default"} onValueChange={(v) => setProfileId(v === "default" ? "" : v)} options={[{ value: "default", label: "Default profile" }, ...(profiles.data?.items ?? []).filter((p) => !p.is_default).map((p) => ({ value: p.id, label: p.name }))]} />
          </Field>
        </div>

        <Field label={`Extensions on this phone${model ? ` (up to ${model.max_lines})` : ""}`}>
          <div className="space-y-2">
            {lines.map((l, i) => (
              <div key={i} className="space-y-1">
                <div className="grid grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2">
                  <span className="w-12 text-[12px] text-muted-fg">Line {i + 1}</span>
                  <Select value={l.extension} onValueChange={(v) => setLines(lines.map((x, j) => (j === i ? { ...x, extension: v } : x)))} placeholder="Extension" options={extList.map((e) => ({ value: e.extension, label: `${e.extension} · ${e.display_name}` }))} />
                  <Input value={l.label ?? ""} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} placeholder="Label on screen (optional)" maxLength={32} />
                  <Button type="button" variant="ghost" size="iconSm" aria-label={`Remove line ${i + 1}`} disabled={lines.length === 1} onClick={() => setLines(lines.filter((_, j) => j !== i))}><X className="h-4 w-4" /></Button>
                </div>
                {lineErr[i] && <p className="pl-14 text-[12.5px] text-danger">{lineErr[i]}</p>}
              </div>
            ))}
            {(!model || lines.length < model.max_lines) && <Button type="button" variant="ghost" size="sm" onClick={() => setLines([...lines, { extension: "" }])}><Plus className="h-4 w-4" />Add a line</Button>}
          </div>
        </Field>

        {model && <KeyDesigner model={model} keys={keys} onChange={setKeys} lines={lines} exts={extList} err={err} />}
      </form>
    </Dialog>
  );
}

/** A picture of the phone's programmable keys: click one to choose what it does. */
function KeyDesigner({ model, keys, onChange, lines, exts, err }: { model: Model; keys: Key[]; onChange: (k: Key[]) => void; lines: Line[]; exts: Extension[]; err: unknown }) {
  const perPage = model.panel.columns.reduce((a, b) => a + b, 0) || model.line_keys;
  const pages = Math.max(1, Math.min(model.panel.pages || 1, Math.ceil(model.line_keys / perPage)));
  const [page, setPage] = useState(0);
  const [sel, setSel] = useState<number | null>(null);
  const keyAt = (index: number) => keys.find((k) => (k.module ?? 0) === 0 && k.index === index);
  const setKey = (index: number, p: Partial<Key> | null) => {
    const others = keys.filter((k) => !((k.module ?? 0) === 0 && k.index === index));
    if (!p) return onChange(others);
    const cur = keyAt(index) ?? { module: 0, index, type: "none" as KeyType };
    onChange([...others, { ...cur, ...p }].sort((a, b) => (a.module ?? 0) - (b.module ?? 0) || a.index - b.index));
  };
  const types = model.key_types.filter((t) => t !== "none");
  const extName = (n?: string) => exts.find((e) => e.extension === n)?.display_name;

  // Column layout for the current page: e.g. [5, 5] puts five keys either side of the screen.
  const cols: number[][] = [];
  let next = page * perPage + 1;
  for (const n of model.panel.columns.length ? model.panel.columns : [model.line_keys]) {
    const col: number[] = [];
    for (let i = 0; i < n && next <= model.line_keys; i++) col.push(next++);
    cols.push(col);
  }
  const cur = sel ? keyAt(sel) : undefined;
  const keyErr = sel ? (() => { const i = keys.findIndex((k) => (k.module ?? 0) === 0 && k.index === sel); return i >= 0 ? fe(err, `keys[${i}].value`) ?? fe(err, `keys[${i}].type`) ?? fe(err, `keys[${i}].label`) : undefined; })() : undefined;
  const anyKeyErr = keys.some((_, i) => fe(err, `keys[${i}].value`) || fe(err, `keys[${i}].type`) || fe(err, `keys[${i}].label`));

  function Slot({ index }: { index: number }) {
    const k = keyAt(index);
    const on = sel === index;
    const text = k ? k.label || (k.type === "blf" ? extName(k.value) ?? k.value : k.type === "line" ? `Line ${k.value ?? ""}` : KEY_TYPE[k.type].label) : "";
    return (
      <button
        type="button"
        onClick={() => setSel(on ? null : index)}
        className={cn(
          "flex h-9 w-full min-w-0 items-center gap-1.5 rounded-md border px-2 text-left text-[11.5px] transition-colors",
          on ? "border-primary bg-primary/10 ring-2 ring-primary/30" : k ? "border-border bg-card hover:border-primary/50" : "border-dashed border-border/80 text-muted-fg hover:border-primary/50",
        )}
        aria-label={`Key ${index}${k ? `: ${KEY_TYPE[k.type].label} ${k.value ?? ""}` : ": empty"}`}
      >
        <span className={cn("h-2 w-2 shrink-0 rounded-full", k?.type === "blf" || k?.type === "park_slot" ? "bg-success" : k ? "bg-primary/60" : "bg-muted-fg/30")} />
        <span className="truncate">{text || <span className="opacity-60">{index}</span>}</span>
      </button>
    );
  }

  return (
    <Field label="Keys">
      <div className="rounded-xl border border-border bg-subtle/60 p-3">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-[12px] text-muted-fg">{model.line_keys} programmable keys{model.panel.note ? ` · ${model.panel.note}` : ""}{model.expansion ? ` · expansion modules (${model.expansion.name}) can be added later` : ""}</span>
          {pages > 1 && (
            <div className="flex gap-1">
              {Array.from({ length: pages }).map((_, p) => (
                <button key={p} type="button" onClick={() => { setPage(p); setSel(null); }} className={cn("rounded px-2 py-0.5 text-[11.5px] font-medium", page === p ? "bg-primary text-primary-fg" : "bg-card text-muted-fg hover:text-fg")}>Page {p + 1}</button>
              ))}
            </div>
          )}
        </div>
        <div className={cn("grid items-start gap-3", cols.length === 2 ? "grid-cols-[1fr_1.2fr_1fr]" : "grid-cols-[1fr_1.2fr]")}>
          <div className="space-y-1.5">{(cols[0] ?? []).map((i) => <Slot key={i} index={i} />)}</div>
          <div className={cn("flex min-h-[120px] items-center justify-center self-stretch rounded-lg border border-border text-center text-[11px] text-muted-fg", model.panel.screen_color ? "bg-gradient-to-b from-slate-800 to-slate-900 text-slate-300" : "bg-muted")}>
            <div className="px-2">
              <div className="font-medium">{model.name}</div>
              <div className="mt-1 opacity-80">{lines.find((l) => l.extension)?.extension ?? "No line yet"}</div>
            </div>
          </div>
          {cols.length === 2 && <div className="space-y-1.5">{cols[1]!.map((i) => <Slot key={i} index={i} />)}</div>}
        </div>
        {cols.length > 2 && <div className="mt-2 grid grid-cols-3 gap-1.5">{cols.slice(2).flat().map((i) => <Slot key={i} index={i} />)}</div>}

        {sel ? (
          <div className="mt-3 space-y-3 rounded-lg border border-border bg-card p-3">
            <div className="flex items-center justify-between">
              <span className="text-[13px] font-medium">Key {sel}</span>
              <div className="flex gap-1">
                {cur && <Button type="button" variant="ghost" size="sm" onClick={() => setKey(sel, null)}><Trash2 className="h-3.5 w-3.5" />Clear</Button>}
                <Button type="button" variant="ghost" size="iconSm" aria-label="Close key editor" onClick={() => setSel(null)}><X className="h-4 w-4" /></Button>
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Does">
                <Select value={cur?.type ?? ""} onValueChange={(v) => setKey(sel, { type: v as KeyType, value: v === "line" ? "1" : "", label: "" })} placeholder="Choose…" options={types.map((t) => ({ value: t, label: KEY_TYPE[t].label }))} />
              </Field>
              {cur && KEY_TYPE[cur.type].value && (
                <Field label={KEY_TYPE[cur.type].value!} error={keyErr}>
                  {cur.type === "line" ? (
                    <Select value={cur.value ?? "1"} onValueChange={(v) => setKey(sel, { value: v })} options={lines.map((l, i) => ({ value: String(i + 1), label: `Line ${i + 1}${l.extension ? ` · ${l.extension}` : ""}` }))} />
                  ) : EXT_KEYS.includes(cur.type) ? (
                    <Select value={cur.value ?? ""} onValueChange={(v) => setKey(sel, { value: v, label: cur.label || (extName(v) ?? "").slice(0, 32) })} placeholder="Extension" options={exts.map((e) => ({ value: e.extension, label: `${e.extension} · ${e.display_name}` }))} />
                  ) : (
                    <Input value={cur.value ?? ""} onChange={(e) => setKey(sel, { value: e.target.value })} placeholder={KEY_TYPE[cur.type].placeholder} className="font-mono" />
                  )}
                </Field>
              )}
              {cur && (
                <Field label="Label on screen">
                  <Input value={cur.label ?? ""} onChange={(e) => setKey(sel, { label: e.target.value })} maxLength={32} placeholder="Optional" />
                </Field>
              )}
            </div>
          </div>
        ) : (
          <p className={cn("mt-2 text-[12px]", anyKeyErr ? "text-danger" : "text-muted-fg")}>{anyKeyErr ? "Some keys need attention; click the highlighted keys to fix them." : "Click a key to set it. Busy lamp keys light up when that colleague is on a call."}</p>
        )}
      </div>
    </Field>
  );
}

// ---------------------------------------------------------------- Discovered

function DiscoveredTab({ loading, items, canEdit, onAssign, onSites }: { loading: boolean; items: Discovered[]; canEdit: boolean; onAssign: (d: Discovered) => void; onSites: () => void }) {
  return (
    <TableCard
      loading={loading}
      empty={items.length === 0 ? (
        <EmptyState
          icon={<Radar />}
          title="No unassigned phones have asked for settings"
          description="Point phones at a zero-touch link (DHCP option 66 or your vendor's redirect service). Phones that ask but are not assigned yet show up here."
          action={canEdit ? <Button variant="secondary" onClick={onSites}>Zero-touch links</Button> : undefined}
        />
      ) : null}
    >
      <Table>
        <thead><tr><Th>MAC</Th><Th>Phone</Th><Th>Address</Th><Th>First seen</Th><Th>Last seen</Th><Th className="w-px" /></tr></thead>
        <tbody>
          {items.map((d) => (
            <tr key={d.mac} className="hover:bg-subtle/60">
              <Td className="font-mono">{fmtMac(d.mac)}</Td>
              <Td><Tip label={d.user_agent}><span>{VENDOR[d.vendor] ?? d.vendor} {d.model}</span></Tip></Td>
              <Td className="font-mono text-[12.5px]">{d.ip}</Td>
              <Td className="text-muted-fg">{relative(d.first_seen)}</Td>
              <Td className="text-muted-fg">{relative(d.last_seen)}</Td>
              <Td>{canEdit && <Button size="sm" onClick={() => onAssign(d)}><Plus className="h-3.5 w-3.5" />Assign</Button>}</Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </TableCard>
  );
}

// ---------------------------------------------------------------- Profiles

const CODECS = [["opus", "Opus"], ["g722", "G.722 HD"], ["pcma", "G.711 A-law"], ["pcmu", "G.711 µ-law"], ["g729", "G.729"]] as const;

function ProfilesTab({ tid, canEdit }: { tid: string; canEdit: boolean }) {
  const qc = useQueryClient();
  const profiles = useProfiles(tid);
  const [editing, setEditing] = useState<Profile | "new" | null>(null);
  const [deleting, setDeleting] = useState<Profile | null>(null);
  const remove = useMutation({
    mutationFn: (p: Profile) => svc("device-provisioning", `${base(tid)}/profiles/${p.id}`, { method: "DELETE" }),
    onSuccess: () => { toast.success("Profile deleted; its phones now use the default profile."); setDeleting(null); qc.invalidateQueries({ queryKey: ["dp", tid] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const items = profiles.data?.items ?? [];
  return (
    <>
      <TableCard
        loading={profiles.isLoading}
        toolbar={<><p className="text-[12.5px] text-muted-fg">Site-wide phone settings: time zone, network VLAN, audio codecs and security. Every phone uses the default profile unless you choose another.</p>{canEdit && <Button className="ml-auto" size="sm" onClick={() => setEditing("new")}><Plus className="h-4 w-4" />New profile</Button>}</>}
        empty={items.length === 0 ? <EmptyState icon={<Settings2 />} title="No profiles yet" description="Phones use safe defaults: encrypted calls (TLS and SRTP), HD audio, and the appliance's time." /> : null}
      >
        <Table>
          <thead><tr><Th>Profile</Th><Th>Time zone</Th><Th>Voice VLAN</Th><Th>Codecs</Th><Th>Security</Th><Th className="w-px" /></tr></thead>
          <tbody>
            {items.map((p) => (
              <tr key={p.id} className="hover:bg-subtle/60">
                <Td><span className="font-medium">{p.name}</span>{p.is_default && <Badge tone="primary" className="ml-2">Default</Badge>}</Td>
                <Td>{p.settings.timezone ?? <span className="text-muted-fg">Appliance</span>}</Td>
                <Td>{p.settings.voice_vlan?.id ? `VLAN ${p.settings.voice_vlan.id}` : <span className="text-muted-fg">None</span>}</Td>
                <Td className="text-[12.5px]">{(p.settings.codecs ?? []).join(", ") || <span className="text-muted-fg">Default</span>}</Td>
                <Td className="text-[12.5px]">{(p.settings.sip_transport ?? "tls").toUpperCase()} · SRTP {p.settings.srtp ?? "required"}</Td>
                <Td>
                  {canEdit && (
                    <Menu>
                      <MenuTrigger asChild><Button variant="ghost" size="iconSm" aria-label={`Actions for ${p.name}`}><MoreHorizontal className="h-4 w-4" /></Button></MenuTrigger>
                      <MenuContent>
                        <MenuItem icon={<Pencil />} onSelect={() => setEditing(p)}>Edit</MenuItem>
                        {!p.is_default && <><MenuSeparator /><MenuItem icon={<Trash2 />} danger onSelect={() => setDeleting(p)}>Delete</MenuItem></>}
                      </MenuContent>
                    </Menu>
                  )}
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </TableCard>
      {editing && <ProfileDialog tid={tid} profile={editing === "new" ? undefined : editing} onClose={() => setEditing(null)} />}
      <ConfirmDelete open={!!deleting} title={`Delete ${deleting?.name ?? ""}?`} description="Phones using it move to the default profile and update automatically." busy={remove.isPending} onCancel={() => setDeleting(null)} onConfirm={() => deleting && remove.mutate(deleting)} />
    </>
  );
}

function ProfileDialog({ tid, profile, onClose }: { tid: string; profile?: Profile; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(profile?.name ?? "");
  const [isDefault, setIsDefault] = useState(profile?.is_default ?? false);
  const [s, setS] = useState<Settings>(() => ({ sip_transport: "tls", srtp: "required", codecs: ["opus", "g722", "pcma", "pcmu"], lldp: true, ...(profile?.settings ?? {}) }));
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => setS((p) => ({ ...p, [k]: v }));
  const zones = useMemo(() => {
    try {
      return (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf("timeZone");
    } catch {
      return ["Asia/Dubai", "Asia/Riyadh", "Asia/Karachi", "Europe/London", "UTC"];
    }
  }, []);
  const save = useMutation({
    mutationFn: () => {
      const settings: Settings = { ...s };
      if (!settings.voice_vlan?.id) delete settings.voice_vlan;
      if (!settings.timezone) delete settings.timezone;
      if (!settings.ntp_server) delete settings.ntp_server;
      const body = { name, is_default: isDefault, settings };
      return profile
        ? svc("device-provisioning", `${base(tid)}/profiles/${profile.id}`, { method: "PATCH", body })
        : svc("device-provisioning", `${base(tid)}/profiles`, { method: "POST", body });
    },
    onSuccess: () => { toast.success(profile ? "Profile saved. Phones using it update automatically." : "Profile created"); qc.invalidateQueries({ queryKey: ["dp", tid] }); onClose(); },
  });
  const err = save.error;
  const codecs = s.codecs ?? [];

  return (
    <Dialog
      open
      wide
      onOpenChange={(v) => !v && onClose()}
      title={profile ? `Edit ${profile.name}` : "New settings profile"}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button form="profile-form" type="submit" loading={save.isPending}>{profile ? "Save" : "Create profile"}</Button></>}
    >
      <form id="profile-form" className="space-y-5" onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate(); }}>
        {err && !fe(err, "name") && <p className="rounded-lg bg-danger/10 px-3 py-2 text-[13px] text-danger">{errorText(err)}</p>}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name" error={fe(err, "name")}><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Dubai office" required autoFocus /></Field>
          <Field label="Time zone" error={fe(err, "settings.timezone")}>
            <Select value={s.timezone ?? ""} onValueChange={(v) => set("timezone", v)} placeholder="Appliance time zone" options={zones.map((z) => ({ value: z, label: z.replace(/_/g, " ") }))} />
          </Field>
          <Field label="Time server (optional)" error={fe(err, "settings.ntp_server")}><Input value={s.ntp_server ?? ""} onChange={(e) => set("ntp_server", e.target.value)} placeholder="The appliance" className="font-mono" /></Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Voice VLAN" hint="Empty = none" error={fe(err, "settings.voice_vlan.id")}>
              <Input type="number" min={1} max={4094} value={s.voice_vlan?.id ?? ""} onChange={(e) => set("voice_vlan", { ...s.voice_vlan, id: e.target.value ? Number(e.target.value) : undefined })} />
            </Field>
            <Field label="Priority" error={fe(err, "settings.voice_vlan.priority")}>
              <Input type="number" min={0} max={7} value={s.voice_vlan?.priority ?? 5} onChange={(e) => set("voice_vlan", { ...s.voice_vlan, priority: Number(e.target.value) })} disabled={!s.voice_vlan?.id} />
            </Field>
          </div>
        </div>
        <Field label="Audio codecs, in order of preference" error={fe(err, "settings.codecs")}>
          <div className="flex flex-wrap gap-2">
            {CODECS.map(([id, label]) => {
              const on = codecs.includes(id);
              return (
                <button key={id} type="button" aria-pressed={on} onClick={() => set("codecs", on ? codecs.filter((c) => c !== id) : [...codecs, id])} className={cn("rounded-lg border px-3 py-1.5 text-[13px] font-medium transition-colors", on ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-fg hover:text-fg")}>
                  {on && <span className="mr-1 tabular">{codecs.indexOf(id) + 1}.</span>}{label}
                </button>
              );
            })}
          </div>
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Call signalling">
            <Select value={s.sip_transport ?? "tls"} onValueChange={(v) => set("sip_transport", v as Settings["sip_transport"])} options={[{ value: "tls", label: "TLS (encrypted, recommended)" }, { value: "tcp", label: "TCP" }, { value: "udp", label: "UDP" }]} />
          </Field>
          <Field label="Call audio encryption (SRTP)">
            <Select value={s.srtp ?? "required"} onValueChange={(v) => set("srtp", v as Settings["srtp"])} options={[{ value: "required", label: "Required (recommended)" }, { value: "optional", label: "When the other side supports it" }, { value: "off", label: "Off" }]} />
          </Field>
        </div>
        <div className="space-y-3 rounded-lg border border-border p-4">
          {([
            ["lldp", "LLDP", "Lets the phone learn its voice VLAN from the network switch."],
            ["cdp", "CDP", "Cisco Discovery Protocol, for Cisco switches."],
          ] as const).map(([k, l, h]) => (
            <label key={k} className="flex items-start justify-between gap-4">
              <span><span className="block text-[13px] font-medium">{l}</span><span className="block text-[12px] text-muted-fg">{h}</span></span>
              <Switch checked={!!s[k]} onCheckedChange={(v) => set(k, v)} />
            </label>
          ))}
          <label className="flex items-start justify-between gap-4">
            <span><span className="block text-[13px] font-medium">802.1X network sign-in</span><span className="block text-[12px] text-muted-fg">The phone proves itself to the switch with its own certificate (EAP-TLS).</span></span>
            <Switch checked={!!s.dot1x?.enabled} onCheckedChange={(v) => set("dot1x", { enabled: v })} />
          </label>
          <label className="flex items-start justify-between gap-4">
            <span><span className="block text-[13px] font-medium">Default profile</span><span className="block text-[12px] text-muted-fg">Used by every phone that has no profile chosen.</span></span>
            <Switch checked={isDefault} onCheckedChange={setIsDefault} />
          </label>
        </div>
      </form>
    </Dialog>
  );
}

// ---------------------------------------------------------------- Zero-touch sites

function SitesTab({ tid, canEdit }: { tid: string; canEdit: boolean }) {
  const qc = useQueryClient();
  const sites = useQuery({ queryKey: ["dp", tid, "sites"], queryFn: () => svc<{ items: Site[] }>("device-provisioning", `${base(tid)}/sites`) });
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<Site | null>(null);
  const revoke = useMutation({
    mutationFn: (s: Site) => svc("device-provisioning", `${base(tid)}/sites/${s.id}`, { method: "DELETE" }),
    onSuccess: () => { toast.success("Link revoked"); setRevoking(null); qc.invalidateQueries({ queryKey: ["dp", tid, "sites"] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const items = sites.data?.items ?? [];
  return (
    <>
      <div className="mb-4 grid gap-3 md:grid-cols-3">
        {[
          [<Router key="r" className="h-4 w-4" />, "1. Create a link", "One per site or network. Put it in DHCP option 66, or in Yealink RPS, Poly ZTP or Cisco's activation service."],
          [<Radar key="d" className="h-4 w-4" />, "2. Plug phones in", "Phones that ask appear under Discovered. They get nothing until you assign them."],
          [<Check key="c" className="h-4 w-4" />, "3. Assign and allow", "Assigning opens a short window in which that one phone (by MAC) may set itself up."],
        ].map(([icon, t, d]) => (
          <Card key={String(t)} className="p-4">
            <div className="flex items-center gap-2 text-[13px] font-semibold"><span className="text-primary">{icon}</span>{t}</div>
            <p className="mt-1 text-[12.5px] leading-relaxed text-muted-fg">{d}</p>
          </Card>
        ))}
      </div>
      <TableCard
        loading={sites.isLoading}
        toolbar={<><p className="text-[12.5px] text-muted-fg">Links are shown once when created. A lost link can be revoked and replaced.</p>{canEdit && <Button className="ml-auto" size="sm" onClick={() => setCreating(true)}><Plus className="h-4 w-4" />New link</Button>}</>}
        empty={items.length === 0 ? <EmptyState icon={<Router />} title="No zero-touch links" description="Without one, phones are set up with a one-time activation link each." /> : null}
      >
        <Table>
          <thead><tr><Th>Link</Th><Th>Expires</Th><Th className="w-px" /></tr></thead>
          <tbody>
            {items.map((s) => (
              <tr key={s.id} className="hover:bg-subtle/60">
                <Td className="font-medium">{s.label || "Untitled"}</Td>
                <Td className="text-muted-fg">{s.expires_at ? dateTime(s.expires_at) : "Never"}</Td>
                <Td>{canEdit && <Button variant="ghost" size="sm" onClick={() => setRevoking(s)}><Trash2 className="h-3.5 w-3.5" />Revoke</Button>}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </TableCard>
      {creating && <SiteDialog tid={tid} onClose={() => { setCreating(false); qc.invalidateQueries({ queryKey: ["dp", tid, "sites"] }); }} />}
      <ConfirmDelete open={!!revoking} title={`Revoke ${revoking?.label || "this link"}?`} description="Phones already set up keep working. New phones can no longer use this link." action="Revoke" busy={revoke.isPending} onCancel={() => setRevoking(null)} onConfirm={() => revoking && revoke.mutate(revoking)} />
    </>
  );
}

function SiteDialog({ tid, onClose }: { tid: string; onClose: () => void }) {
  const [label, setLabel] = useState("");
  const [expires, setExpires] = useState("0");
  const create = useMutation({
    mutationFn: () => svc<{ https_url: string; http_url: string; note?: string }>("device-provisioning", `${base(tid)}/sites`, { method: "POST", body: { label, expires_hours: Number(expires) } }),
  });
  const r = create.data;
  return (
    <Dialog
      open
      wide
      onOpenChange={(v) => !v && onClose()}
      title={r ? "Zero-touch link created" : "New zero-touch link"}
      description={r ? "Shown once. Copy it into your DHCP server (option 66) or your phone vendor's redirect service." : undefined}
      footer={r ? <Button onClick={onClose}>Done</Button> : <><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={create.isPending} onClick={() => create.mutate()}>Create link</Button></>}
    >
      {r ? (
        <div className="space-y-3">
          <CopyField label="HTTPS (phones that trust the appliance)" value={r.https_url} />
          <CopyField label="HTTP (factory-new phones; no secrets on it)" value={r.http_url} />
          {r.note && <p className="text-[12.5px] text-muted-fg">{r.note}</p>}
        </div>
      ) : (
        <div className="space-y-4">
          {create.error && <p className="rounded-lg bg-danger/10 px-3 py-2 text-[13px] text-danger">{errorText(create.error)}</p>}
          <Field label="Name" error={fe(create.error, "label")}><Input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={64} placeholder="Head office, floor 2" autoFocus /></Field>
          <Field label="Expires">
            <Select value={expires} onValueChange={setExpires} options={[{ value: "0", label: "Never (revoke it when done)" }, { value: "24", label: "In 1 day" }, { value: "168", label: "In 1 week" }, { value: "720", label: "In 30 days" }]} />
          </Field>
        </div>
      )}
    </Dialog>
  );
}
