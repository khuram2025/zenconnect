import { useMemo, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Activity, AlertTriangle, BookOpen, FileText, Globe, KeyRound, MoreHorizontal, Pencil, Plug, Plus, RotateCw, Trash2, Users, X } from "lucide-react";
import { api, errorText } from "@/lib/api";
import { rolesIn, tenantPath, useMe, useTenantId } from "@/lib/session";
import type { Extension, Page } from "@/lib/types";
import { svc, ServiceGate } from "@/lib/svc";
import { AiPermissionsTab } from "@/components/AiPermissionsTab";
import { IntegrationsOverview } from "@/components/IntegrationsOverview";
import { ApprovalsPanel } from "@/components/ApprovalsPanel";
import { ActionsTab } from "@/components/integrations/ActionsTab";
import { DevelopersTab } from "@/components/integrations/DevelopersTab";
import { relative, dateTime } from "@/lib/format";
import { cn } from "@/lib/cn";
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

// ---- integrations service shapes (services/integrations/openapi.yaml) ----
type FieldType = "string" | "url" | "bool" | "int" | "enum" | "text";
interface ManifestField {
  name: string; label: string; type: FieldType; required?: boolean; required_when?: Record<string, string>;
  secret?: boolean; default?: unknown; enum?: string[]; help?: string; https_only?: boolean;
}
interface Manifest {
  id: string; name: string; category: string; description: string; capabilities: string[]; fields: ManifestField[];
  user_links?: string; egress: string[]; docs?: string;
}
type ConnStatus = "unchecked" | "ok" | "unreachable" | "auth_failed" | "error";
interface Connection {
  id: string; connector: string; name: string; enabled: boolean; config: Record<string, unknown>; secrets_set: string[];
  status: ConnStatus; status_detail?: string; last_checked_at: string | null; created_at: string; updated_at: string;
}
interface UserLink { extension?: string; web_user_id?: string; external_user_id: string; display_name?: string }
type LogStatus = "pending" | "in_flight" | "done" | "failed" | "skipped";
interface CallLog {
  id: string; connection_id: string; call_id: string; status: LogStatus; attempts: number; next_attempt_at: string | null;
  last_error?: string; external_id?: string; created_at: string; updated_at: string;
}

const CAPABILITY: Record<string, string> = {
  contact_lookup: "Caller lookup",
  call_logging: "Call logging",
  click_to_dial: "Click to dial",
  presence_publish: "Shares presence",
  presence_read: "Reads presence",
  call_events: "Call events",
  missed_call_notify: "Missed-call alerts",
};
const CATEGORY: Record<string, string> = { crm: "CRM", collaboration: "Collaboration", automation: "Automation", developer: "Developer", helpdesk: "Help desk" };
const STATUS: Record<ConnStatus, { label: string; tone: "success" | "neutral" | "warning" | "danger" }> = {
  ok: { label: "Connected", tone: "success" },
  unchecked: { label: "Not checked yet", tone: "neutral" },
  unreachable: { label: "Can't reach it", tone: "warning" },
  auth_failed: { label: "Sign-in rejected", tone: "danger" },
  error: { label: "Error", tone: "danger" },
};
const LOG_STATUS: Record<LogStatus, { label: string; tone: "success" | "neutral" | "warning" | "danger" | "info" }> = {
  pending: { label: "Queued", tone: "neutral" },
  in_flight: { label: "Sending", tone: "info" },
  done: { label: "Logged", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  skipped: { label: "Skipped", tone: "warning" },
};
const BRAND: Record<string, string> = { salesforce: "#00A1E0", hubspot: "#FF7A59", teams: "#5B5FC7", webhook: "#475569" };

function ConnectorMark({ id, name, size = 40 }: { id: string; name: string; size?: number }) {
  return (
    <span
      className="flex shrink-0 items-center justify-center rounded-xl font-semibold text-white shadow-sm"
      style={{ width: size, height: size, background: BRAND[id] ?? "hsl(var(--primary))", fontSize: size * 0.42 }}
      aria-hidden
    >
      {id === "webhook" ? <Globe style={{ width: size * 0.5, height: size * 0.5 }} /> : name.slice(0, 1)}
    </span>
  );
}

type Tab = "overview" | "connected" | "catalogue" | "actions" | "developers" | "log" | "permissions";

export function IntegrationsPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  // Integration administrators (migration 116) run integrations like an administrator.
  const isAdmin = rolesIn(me).has("tenant_admin") || rolesIn(me).has("integration_admin");
  const isDeveloper = isAdmin || rolesIn(me).has("developer");
  const [tab, setTab] = useState<Tab>("overview");
  const navigate = useNavigate();
  const catalogue = useQuery({
    queryKey: ["integrations", "catalogue"],
    queryFn: () => svc<{ items: Manifest[] }>("integrations", "integrations/connectors"),
    staleTime: 5 * 60_000,
  });
  const connections = useQuery({
    queryKey: ["integrations", tid, "connections"],
    queryFn: () => svc<Page<Connection>>("integrations", `tenants/${tid}/integrations/connections?limit=200`),
    enabled: isAdmin,
  });
  const [connecting, setConnecting] = useState<{ manifest: Manifest; conn?: Connection } | null>(null);
  const manifests = useMemo(() => new Map((catalogue.data?.items ?? []).map((m) => [m.id, m])), [catalogue.data]);
  const conns = connections.data?.items ?? [];

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <PageHeader
        title="Integrations"
        description="Your systems, connected so people and AI agents can read and act in them."
        actions={
          <>
            <Button variant="secondary" onClick={() => setTab("permissions")}><KeyRound className="h-4 w-4" />Permissions</Button>
            {rolesIn(me).has("tenant_admin") && <Button variant="secondary" onClick={() => navigate(tenantPath(tid, "audit"))}><FileText className="h-4 w-4" />Audit log</Button>}
            {isAdmin && <Button onClick={() => setTab("catalogue")}><Plus className="h-4 w-4" />Connect a system</Button>}
          </>
        }
      />
      <ApprovalsPanel tid={tid} />
      <ServiceGate service="integrations">
        <Tabs
          value={tab}
          onChange={setTab}
          tabs={[
            { id: "overview" as const, label: "Overview" },
            ...(isAdmin
              ? [
                  { id: "connected" as const, label: <>Connected{conns.length > 0 && <span className="rounded bg-muted px-1.5 text-[11px] tabular text-muted-fg">{conns.length}</span>}</> },
                  { id: "catalogue" as const, label: "Add integration" },
                ]
              : []),
            { id: "actions" as const, label: "Actions" },
            ...(isDeveloper ? [{ id: "developers" as const, label: "API & webhooks" }] : []),
            { id: "log" as const, label: "Call logging" },
            { id: "permissions" as const, label: "AI permissions" },
          ]}
        />
        {tab === "overview" && <IntegrationsOverview tid={tid} canConnect={isAdmin} onConnect={() => setTab("catalogue")} />}
        {tab === "actions" && <ActionsTab tid={tid} isAdmin={isAdmin} />}
        {tab === "developers" && isDeveloper && <DevelopersTab tid={tid} isAdmin={isAdmin} isCompanyAdmin={rolesIn(me).has("tenant_admin")} />}
        {tab === "connected" && (
          <ConnectedTab
            tid={tid}
            loading={connections.isLoading || catalogue.isLoading}
            conns={conns}
            manifests={manifests}
            onBrowse={() => setTab("catalogue")}
            onEdit={(conn) => {
              const m = manifests.get(conn.connector);
              if (m) setConnecting({ manifest: m, conn });
            }}
          />
        )}
        {tab === "catalogue" && <CatalogueTab loading={catalogue.isLoading} manifests={catalogue.data?.items ?? []} conns={conns} onConnect={(m) => setConnecting({ manifest: m })} />}
        {tab === "log" && <LogTab tid={tid} isAdmin={isAdmin} conns={conns} />}
        {tab === "permissions" && <AiPermissionsTab tid={tid} />}
        {connecting && (
          <ConnectionDialog
            tid={tid}
            manifest={connecting.manifest}
            conn={connecting.conn}
            onClose={(created) => {
              setConnecting(null);
              if (created) setTab("connected");
            }}
          />
        )}
      </ServiceGate>
    </div>
  );
}

// ---------------------------------------------------------------- Connected

function ConnectedTab({ tid, loading, conns, manifests, onBrowse, onEdit }: {
  tid: string; loading: boolean; conns: Connection[]; manifests: Map<string, Manifest>; onBrowse: () => void; onEdit: (c: Connection) => void;
}) {
  const qc = useQueryClient();
  const [deleting, setDeleting] = useState<Connection | null>(null);
  const [linking, setLinking] = useState<{ conn: Connection; manifest: Manifest } | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["integrations", tid] });
  const toggle = useMutation({
    mutationFn: (c: Connection) => svc("integrations", `tenants/${tid}/integrations/connections/${c.id}`, { method: "PATCH", body: { enabled: !c.enabled } }),
    onSuccess: refresh,
    onError: (e) => toast.error(errorText(e)),
  });
  const test = useMutation({
    mutationFn: (c: Connection) => svc<{ status: ConnStatus; detail?: string; latency_ms?: number }>("integrations", `tenants/${tid}/integrations/connections/${c.id}/test`, { method: "POST", body: {} }),
    onSuccess: (r, c) => {
      if (r.status === "ok") toast.success(`${c.name} is connected${r.latency_ms ? ` (${r.latency_ms} ms)` : ""}`);
      else toast.error(`${c.name}: ${STATUS[r.status]?.label ?? r.status}${r.detail ? `. ${r.detail}` : ""}`);
      refresh();
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const remove = useMutation({
    mutationFn: (c: Connection) => svc("integrations", `tenants/${tid}/integrations/connections/${c.id}`, { method: "DELETE" }),
    onSuccess: () => { toast.success("Integration removed"); setDeleting(null); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });

  if (loading) return <div className="grid gap-4 md:grid-cols-2">{[0, 1].map((i) => <Skeleton key={i} className="h-44" />)}</div>;
  if (conns.length === 0) {
    return (
      <Card>
        <EmptyState
          icon={<Plug />}
          title="No integrations yet"
          description="Connect Salesforce, HubSpot, Microsoft Teams or a webhook. Callers are matched to records the moment the phone rings."
          action={<Button onClick={onBrowse}><Plus className="h-4 w-4" />Add an integration</Button>}
        />
      </Card>
    );
  }

  return (
    <>
      <div className="grid gap-4 md:grid-cols-2">
        {conns.map((c) => {
          const m = manifests.get(c.connector);
          const st = STATUS[c.status] ?? STATUS.error;
          return (
            <Card key={c.id} className={cn("flex flex-col", !c.enabled && "opacity-75")}>
              <div className="flex items-start gap-3 px-5 pt-5">
                <ConnectorMark id={c.connector} name={m?.name ?? c.connector} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <h3 className="truncate text-[15px] font-semibold">{c.name}</h3>
                    {!c.enabled && <Badge>Paused</Badge>}
                  </div>
                  <p className="text-[12.5px] text-muted-fg">{m?.name ?? c.connector}{m ? ` · ${CATEGORY[m.category] ?? m.category}` : ""}</p>
                </div>
                <Menu>
                  <MenuTrigger asChild>
                    <Button variant="ghost" size="iconSm" aria-label={`Actions for ${c.name}`}><MoreHorizontal className="h-4 w-4" /></Button>
                  </MenuTrigger>
                  <MenuContent>
                    <MenuItem icon={<Pencil />} onSelect={() => onEdit(c)}>Edit settings</MenuItem>
                    {m?.user_links && <MenuItem icon={<Users />} onSelect={() => setLinking({ conn: c, manifest: m })}>Link users</MenuItem>}
                    <MenuSeparator />
                    <MenuItem icon={<Trash2 />} danger onSelect={() => setDeleting(c)}>Remove</MenuItem>
                  </MenuContent>
                </Menu>
              </div>
              <div className="px-5 py-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={st.tone}>{st.label}</Badge>
                  <span className="text-[12px] text-muted-fg">{c.last_checked_at ? `Checked ${relative(c.last_checked_at)}` : "Never checked"}</span>
                </div>
                {c.status_detail && c.status !== "ok" && <p className="mt-2 line-clamp-2 text-[12.5px] text-muted-fg">{c.status_detail}</p>}
                {m && (
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {m.capabilities.map((cap) => <span key={cap} className="rounded-md bg-muted px-1.5 py-0.5 text-[11.5px] text-muted-fg">{CAPABILITY[cap] ?? cap}</span>)}
                  </div>
                )}
              </div>
              <div className="mt-auto flex items-center justify-between gap-3 border-t border-border px-5 py-3">
                <label className="flex items-center gap-2 text-[12.5px] text-muted-fg">
                  <Switch checked={c.enabled} onCheckedChange={() => toggle.mutate(c)} aria-label={c.enabled ? "Pause" : "Turn on"} />
                  {c.enabled ? "On" : "Paused"}
                </label>
                <div className="flex gap-2">
                  {m?.user_links && <Button variant="ghost" size="sm" onClick={() => setLinking({ conn: c, manifest: m })}><Users className="h-4 w-4" />Users</Button>}
                  <Button variant="secondary" size="sm" loading={test.isPending && test.variables?.id === c.id} onClick={() => test.mutate(c)}><Activity className="h-4 w-4" />Test</Button>
                </div>
              </div>
            </Card>
          );
        })}
      </div>
      <ConfirmDelete
        open={!!deleting}
        title={`Remove ${deleting?.name ?? ""}?`}
        description="Its saved credentials, user links and any calls still waiting to be logged are deleted. Calls already logged in the other system stay there."
        action="Remove"
        busy={remove.isPending}
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting)}
      />
      {linking && <UserLinksDialog tid={tid} conn={linking.conn} manifest={linking.manifest} onClose={() => setLinking(null)} />}
    </>
  );
}

// ---------------------------------------------------------------- Catalogue

function CatalogueTab({ loading, manifests, conns, onConnect }: { loading: boolean; manifests: Manifest[]; conns: Connection[]; onConnect: (m: Manifest) => void }) {
  if (loading) return <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-52" />)}</div>;
  return (
    <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
      {manifests.map((m) => {
        const count = conns.filter((c) => c.connector === m.id).length;
        return (
          <Card key={m.id} className="flex flex-col p-5">
            <div className="flex items-center gap-3">
              <ConnectorMark id={m.id} name={m.name} />
              <div>
                <h3 className="text-[15px] font-semibold">{m.name}</h3>
                <p className="text-[12px] text-muted-fg">{CATEGORY[m.category] ?? m.category}</p>
              </div>
              {count > 0 && <Badge tone="success" className="ml-auto">{count} connected</Badge>}
            </div>
            <p className="mt-3 text-[13px] leading-relaxed text-muted-fg">{m.description}</p>
            <div className="mt-3 flex flex-wrap gap-1.5">
              {m.capabilities.map((cap) => <span key={cap} className="rounded-md bg-muted px-1.5 py-0.5 text-[11.5px] text-muted-fg">{CAPABILITY[cap] ?? cap}</span>)}
            </div>
            <div className="mt-auto pt-4">
              <Button variant={count ? "secondary" : "primary"} className="w-full" onClick={() => onConnect(m)}>
                <Plus className="h-4 w-4" />{count ? "Add another" : "Connect"}
              </Button>
            </div>
          </Card>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- Connection form (generated from the manifest)

const isRequired = (f: ManifestField, values: Record<string, unknown>) =>
  !!f.required || (f.required_when ? Object.entries(f.required_when).every(([k, v]) => String(values[k] ?? "") === v) : false);

/** Fields needed only for another option (e.g. another sign-in method) are hidden. */
const shown = (f: ManifestField, values: Record<string, unknown>) => !f.required_when || isRequired(f, values);

function initialValues(m: Manifest, conn?: Connection) {
  const v: Record<string, unknown> = {};
  for (const f of m.fields) {
    if (f.secret) v[f.name] = "";
    else if (conn && f.name in conn.config) v[f.name] = conn.config[f.name];
    else v[f.name] = f.default ?? (f.type === "bool" ? false : "");
  }
  return v;
}

function ConnectionDialog({ tid, manifest: m, conn, onClose }: { tid: string; manifest: Manifest; conn?: Connection; onClose: (created?: boolean) => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(conn?.name ?? m.name);
  const [values, setValues] = useState<Record<string, unknown>>(() => initialValues(m, conn));
  const [missing, setMissing] = useState<Set<string>>(new Set());
  const set = (k: string, v: unknown) => setValues((p) => ({ ...p, [k]: v }));

  const save = useMutation({
    mutationFn: () => {
      const config: Record<string, unknown> = {};
      const secrets: Record<string, string> = {};
      for (const f of m.fields) {
        const v = values[f.name];
        if (f.secret) {
          if (typeof v === "string" && v !== "" && shown(f, values)) secrets[f.name] = v;
          continue;
        }
        if (f.type === "int") config[f.name] = v === "" || v === null ? (conn ? null : undefined) : Number(v);
        else if (f.type === "bool") config[f.name] = !!v;
        else config[f.name] = v === "" ? (conn ? null : undefined) : v;
      }
      for (const k of Object.keys(config)) if (config[k] === undefined) delete config[k];
      const base = `tenants/${tid}/integrations/connections`;
      return conn
        ? svc<Connection>("integrations", `${base}/${conn.id}`, { method: "PATCH", body: { name, config, ...(Object.keys(secrets).length ? { secrets } : {}) } })
        : svc<Connection>("integrations", base, { method: "POST", body: { connector: m.id, name, enabled: true, config, secrets } });
    },
    onSuccess: async (c) => {
      qc.invalidateQueries({ queryKey: ["integrations", tid] });
      // Check the new settings straight away so the card shows a real status.
      svc("integrations", `tenants/${tid}/integrations/connections/${c.id}/test`, { method: "POST", body: {} })
        .then(() => qc.invalidateQueries({ queryKey: ["integrations", tid] }))
        .catch(() => {});
      toast.success(conn ? "Settings saved. Checking the connection…" : `${m.name} connected. Checking the connection…`);
      onClose(!conn);
    },
  });
  const err = save.error;

  function submit(e: FormEvent) {
    e.preventDefault();
    const miss = new Set(
      m.fields
        .filter((f) => shown(f, values) && isRequired(f, values))
        .filter((f) => (f.secret ? !values[f.name] && !conn?.secrets_set.includes(f.name) : values[f.name] === "" || values[f.name] === undefined || values[f.name] === null))
        .map((f) => f.name),
    );
    setMissing(miss);
    if (miss.size === 0) save.mutate();
  }

  return (
    <Dialog
      open
      wide
      onOpenChange={(v) => !v && onClose()}
      title={<span className="flex items-center gap-3"><ConnectorMark id={m.id} name={m.name} size={32} />{conn ? `Edit ${conn.name}` : `Connect ${m.name}`}</span>}
      description={m.description}
      footer={<><Button variant="secondary" onClick={() => onClose()}>Cancel</Button><Button form="conn-form" type="submit" loading={save.isPending}>{conn ? "Save" : "Connect"}</Button></>}
    >
      <form id="conn-form" className="space-y-4" onSubmit={submit} noValidate>
        {err && !fe(err, "name") && !m.fields.some((f) => fe(err, `config.${f.name}`) || fe(err, `secrets.${f.name}`) || fe(err, f.name)) && (
          <p className="rounded-lg bg-danger/10 px-3 py-2 text-[13px] text-danger">{errorText(err)}</p>
        )}
        {m.docs && (
          <div className="flex gap-2.5 rounded-lg border border-info/25 bg-info/5 px-3 py-2.5 text-[12.5px] leading-relaxed">
            <BookOpen className="mt-0.5 h-4 w-4 shrink-0 text-info" />
            <span>{m.docs}</span>
          </div>
        )}
        <Field label="Name" hint="How this connection is shown to admins and agents." error={fe(err, "name")}>
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} required />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          {m.fields.filter((f) => shown(f, values)).map((f) => {
            const req = isRequired(f, values);
            const error = (missing.has(f.name) ? `${f.label} is required` : undefined) ?? fe(err, `config.${f.name}`) ?? fe(err, `secrets.${f.name}`) ?? fe(err, f.name);
            const savedSecret = f.secret && conn?.secrets_set.includes(f.name);
            const label = `${f.label}${req || f.type === "enum" || f.default !== undefined ? "" : " (optional)"}`;
            const wide = f.type === "text" || f.type === "url";
            const id = `f-${f.name}`;
            if (f.type === "bool") {
              return (
                <label key={f.name} htmlFor={id} className="flex items-start justify-between gap-4 rounded-lg border border-border px-3 py-2.5 sm:col-span-2">
                  <span><span className="block text-[13px] font-medium">{f.label}</span>{f.help && <span className="block text-[12px] text-muted-fg">{f.help}</span>}</span>
                  <Switch id={id} checked={!!values[f.name]} onCheckedChange={(v) => set(f.name, v)} />
                </label>
              );
            }
            const hint = savedSecret ? "Saved. Leave blank to keep it." : f.help;
            return (
              <div key={f.name} className={cn(wide && "sm:col-span-2")}>
                <Field label={label} hint={hint} error={error} htmlFor={id}>
                  {f.type === "enum" ? (
                    <Select id={id} value={String(values[f.name] ?? "")} onValueChange={(v) => set(f.name, v)} options={(f.enum ?? []).map((o) => ({ value: o, label: o.replace(/_/g, " ") }))} />
                  ) : f.type === "text" ? (
                    <Textarea id={id} value={String(values[f.name] ?? "")} onChange={(e) => set(f.name, e.target.value)} className={cn(f.secret && "font-mono text-[12px]")} placeholder={savedSecret ? "••••••••" : undefined} spellCheck={false} />
                  ) : (
                    <Input
                      id={id}
                      type={f.secret ? "password" : f.type === "int" ? "number" : f.type === "url" ? "url" : "text"}
                      autoComplete={f.secret ? "new-password" : "off"}
                      value={String(values[f.name] ?? "")}
                      onChange={(e) => set(f.name, e.target.value)}
                      placeholder={savedSecret ? "••••••••" : f.type === "url" && f.https_only ? "https://" : undefined}
                      className={cn((f.type === "url" || f.secret) && "font-mono text-[12.5px]")}
                    />
                  )}
                </Field>
              </div>
            );
          })}
        </div>
        {m.egress.length > 0 && (
          <div className="rounded-lg bg-muted/60 px-3 py-2.5 text-[12px] text-muted-fg">
            <span className="font-medium text-fg">Firewall:</span> this appliance needs outbound access to {m.egress.join(", ")}.
          </div>
        )}
        <p className="text-[12px] text-muted-fg">Passwords and keys are encrypted when saved and are never shown again.</p>
      </form>
    </Dialog>
  );
}

// ---------------------------------------------------------------- User links

function UserLinksDialog({ tid, conn, manifest, onClose }: { tid: string; conn: Connection; manifest: Manifest; onClose: () => void }) {
  const qc = useQueryClient();
  const path = `tenants/${tid}/integrations/connections/${conn.id}/user_links`;
  const links = useQuery({ queryKey: ["integrations", tid, "links", conn.id], queryFn: () => svc<{ items: UserLink[] }>("integrations", path) });
  const exts = useQuery({ queryKey: ["extensions", tid, "all"], queryFn: () => api<Page<Extension>>(`/tenants/${tid}/extensions?limit=200`) });
  const [rows, setRows] = useState<UserLink[] | null>(null);
  const list = rows ?? links.data?.items ?? [];
  const edit = (i: number, p: Partial<UserLink>) => setRows(list.map((r, j) => (j === i ? { ...r, ...p } : r)));
  const save = useMutation({
    mutationFn: () => svc("integrations", path, { method: "PUT", body: { items: list.filter((r) => r.external_user_id.trim() && r.extension).map((r) => ({ extension: r.extension, external_user_id: r.external_user_id.trim(), display_name: r.display_name || undefined })) } }),
    onSuccess: () => { toast.success("User links saved"); qc.invalidateQueries({ queryKey: ["integrations", tid, "links", conn.id] }); onClose(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const extOptions = (exts.data?.items ?? []).map((e) => ({ value: e.extension, label: `${e.extension} · ${e.display_name}` }));

  return (
    <Dialog
      open
      wide
      onOpenChange={(v) => !v && onClose()}
      title={`Link users to ${conn.name}`}
      description={`Match each extension to its ${manifest.user_links}. Calls are then logged as that person, and click-to-dial rings their phone.`}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={save.isPending} onClick={() => save.mutate()}>Save links</Button></>}
    >
      {links.isLoading ? <Skeleton className="h-32" /> : (
        <div className="space-y-2">
          {list.length === 0 && <p className="rounded-lg bg-muted/60 px-3 py-3 text-center text-[13px] text-muted-fg">No users linked yet.</p>}
          {list.map((r, i) => (
            <div key={i} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_auto] items-center gap-2">
              <Select value={r.extension ?? ""} onValueChange={(v) => edit(i, { extension: v })} options={extOptions} placeholder="Extension" />
              <Input value={r.external_user_id} onChange={(e) => edit(i, { external_user_id: e.target.value })} placeholder={manifest.user_links?.split(";")[0]} className="font-mono text-[12.5px]" aria-label="Remote user id" />
              <Button variant="ghost" size="iconSm" aria-label="Remove link" onClick={() => setRows(list.filter((_, j) => j !== i))}><X className="h-4 w-4" /></Button>
            </div>
          ))}
          <Button variant="ghost" size="sm" onClick={() => setRows([...list, { extension: "", external_user_id: "" }])}><Plus className="h-4 w-4" />Add a link</Button>
        </div>
      )}
    </Dialog>
  );
}

// ---------------------------------------------------------------- Call logging outbox

function LogTab({ tid, isAdmin, conns }: { tid: string; isAdmin: boolean; conns: Connection[] }) {
  const qc = useQueryClient();
  const [status, setStatus] = useState<string>("");
  const logs = useQuery({
    queryKey: ["integrations", tid, "logs", status],
    queryFn: () => svc<Page<CallLog>>("integrations", `tenants/${tid}/integrations/call_logs?limit=100${status ? `&status=${status}` : ""}`),
    refetchInterval: 15_000,
  });
  const retry = useMutation({
    mutationFn: (l: CallLog) => svc("integrations", `tenants/${tid}/integrations/call_logs/${l.id}/retry`, { method: "POST", body: {} }),
    onSuccess: () => { toast.success("Queued to send again"); qc.invalidateQueries({ queryKey: ["integrations", tid, "logs"] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const names = new Map(conns.map((c) => [c.id, c.name]));
  const items = logs.data?.items ?? [];
  const failed = items.filter((l) => l.status === "failed").length;

  return (
    <TableCard
      loading={logs.isLoading}
      toolbar={
        <>
          <div className="w-48">
            <Select
              value={status || "all"}
              onValueChange={(v) => setStatus(v === "all" ? "" : v)}
              options={[{ value: "all", label: "All calls" }, ...Object.entries(LOG_STATUS).map(([k, v]) => ({ value: k, label: v.label }))]}
            />
          </div>
          {failed > 0 && !status && <span className="inline-flex items-center gap-1.5 text-[12.5px] text-danger"><AlertTriangle className="h-3.5 w-3.5" />{failed} failed on this page</span>}
          <p className="ml-auto text-[12px] text-muted-fg">Each finished call is written to the connected systems. Failed ones are retried automatically.</p>
        </>
      }
      empty={items.length === 0 ? <EmptyState icon={<Activity />} title={status ? "Nothing with this status" : "No calls logged yet"} description={status ? undefined : "Calls appear here once an integration with call logging is connected."} /> : null}
    >
      <Table>
        <thead><tr><Th>When</Th><Th>Integration</Th><Th>Call</Th><Th>Status</Th><Th className="text-right">Attempts</Th><Th>Details</Th><Th className="w-px" /></tr></thead>
        <tbody>
          {items.map((l) => {
            const st = LOG_STATUS[l.status] ?? LOG_STATUS.failed;
            return (
              <tr key={l.id} className="hover:bg-subtle/60">
                <Td className="whitespace-nowrap tabular text-muted-fg">{dateTime(l.created_at)}</Td>
                <Td>{names.get(l.connection_id) ?? <span className="font-mono text-[12px] text-muted-fg">{l.connection_id.slice(0, 8)}</span>}</Td>
                <Td className="font-mono text-[12px] text-muted-fg">{l.call_id.slice(0, 8)}</Td>
                <Td><Badge tone={st.tone}>{st.label}</Badge></Td>
                <Td className="text-right tabular">{l.attempts}</Td>
                <Td className="max-w-[320px]">
                  {l.last_error ? <span className="line-clamp-2 text-[12.5px] text-danger">{l.last_error}</span> : l.external_id ? <span className="font-mono text-[12px] text-muted-fg">Record {l.external_id}</span> : l.next_attempt_at ? <span className="text-[12.5px] text-muted-fg">Next try {relative(l.next_attempt_at)}</span> : <span className="text-muted-fg">–</span>}
                </Td>
                <Td>
                  {isAdmin && (l.status === "failed" || l.status === "skipped") && (
                    <Button variant="ghost" size="sm" loading={retry.isPending && retry.variables?.id === l.id} onClick={() => retry.mutate(l)}><RotateCw className="h-3.5 w-3.5" />Retry</Button>
                  )}
                </Td>
              </tr>
            );
          })}
        </tbody>
      </Table>
    </TableCard>
  );
}
