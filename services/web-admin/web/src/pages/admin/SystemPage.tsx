import { word } from "@/lib/words";
import { displayZone } from "@/lib/zone";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import {
  Activity, AlertTriangle, Archive, BellRing, CheckCircle2, CircleDashed, Database, Download, FileKey2, HardDrive,
  History, LifeBuoy, RotateCcw, Search, ServerCog, ShieldCheck, Timer, Trash2, Upload, XCircle,
} from "lucide-react";
import { toast } from "sonner";
import { ApiError, errorText } from "@/lib/api";
import { svc, ServiceGate } from "@/lib/svc";
import { rolesIn, useMe, useTenantId } from "@/lib/session";
import { dateTime, relative } from "@/lib/format";
import { cn } from "@/lib/cn";
import { Card, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge as BaseBadge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Dialog } from "@/components/ui/dialog";
import { EmptyState, PageHeader, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { ConfirmDelete, Tabs } from "@/components/admin";
import { CapacityTab, StandbyCard, TAKEOVER_REASON, type Standby } from "./SystemCapacity";
import { StatusPageTab } from "./SystemStatusPage";

// ---- shapes (services/ops/openapi.yaml) ----

type State = "up" | "degraded" | "down" | "unknown";
interface Service { name: string; group: string; label: string; check: string; state: State; detail?: string; latency_ms: number; optional?: boolean }
interface Alert {
  id: number; tenant_id?: string; rule: string; subject: string; severity: "info" | "warning" | "critical"; state: "firing" | "resolved";
  summary: string; value?: string; started_at: string; last_seen_at: string; resolved_at?: string | null; acked_by?: string; acked_at?: string | null;
}
interface BackupRun {
  id: string; kind: "backup" | "restore_test" | "takeover" | "restore"; started_at: string; finished_at?: string | null; ok: boolean; error?: string; file_name?: string;
  size_bytes?: number; sha256?: string; encrypted?: boolean | null; duration_ms?: number; report?: Record<string, unknown>;
}
interface Status {
  at: string; site: boolean; hostname: string; version: string;
  services?: Service[];
  postgres?: { up: boolean; connections: number; max_connections: number; size_bytes: number };
  nats?: { up: boolean; jetstream: boolean; storage_used: number; storage_reserved: number; connections: number };
  disks?: Array<{ name: string; total_bytes: number; free_bytes: number }>;
  certificates?: Array<{ name: string; subject: string; not_after: string; error?: string }>;
  trunks: Array<{ id: string; name: string; state: string; detail?: string }>;
  queues: Array<{ id: string; name: string; waiting: number; longest_wait_seconds: number; agents_logged_in: number; below_target: string[] | null }>;
  connectors: Array<{ id: string; name: string; kind: string; status: string; detail?: string }>;
  ai_providers: Array<{ id: string; name: string; provider: string; status: string }>;
  alerts_firing: Alert[];
  standby?: Standby | null;
  licence?: { state: string; message?: string };
  backups?: { configured: boolean; last_backup?: BackupRun; last_success?: string; last_restore_test?: BackupRun; last_restore_ok?: string; last_recovery?: BackupRun };
  collect_errors?: string[];
}
interface Rule { id: string; severity: string; area: string; title: string; when: string; for: string; action: string }
interface Channel { id: string; tenant_id?: string; kind: "email" | "teams" | "snmp" | "syslog"; name: string; target?: string; target_hint?: string; min_severity: string; enabled: boolean; configured: boolean; delivery?: "sent" | "mocked" }
interface Notification { id: number; alert_id: number; kind: string; transition: string; status: "queued" | "sent" | "failed" | "mocked"; error?: string; rendered: string; created_at: string; channel: string }
interface LogLine { at: string; service: string; level: "error" | "warn" | "info" | "debug"; message: string }
interface LicenceStatus {
  state: "unlicensed" | "valid" | "warning" | "grace" | "restricted"; days_left?: number;
  licence?: { id: string; customer: string; expires_at: string; not_before: string; appliance_id?: string; limits: Record<string, number>; features: string[] | null };
  usage: Record<string, number>; limits: Record<string, number>; can_add: Record<string, boolean>;
  warnings: Array<{ code: string; severity: string; resource?: string; message: string; grace_ends_at?: string }>; grace_ends_at?: string; calls_affected: false;
}
interface LicenceView { status: LicenceStatus; history: Array<{ id: string; licence_id: string; customer: string; expires_at: string; installed_at: string; removed_at?: string }>; appliance_id: string; trusted_keys: string[] }
interface Change {
  id: number; at: string; table: string; area: string; label: string; op: "insert" | "update" | "delete"; key: Record<string, unknown>;
  old?: Record<string, unknown>; new?: Record<string, unknown>; changed: string[]; actor_id?: string; actor_name?: string; actor_app?: string;
  revert_of?: number; reverted_by?: number; import_id?: string; name?: string;
}
interface TableInfo { table: string; area: string; label: string; exportable: boolean }
interface ImportResult {
  id: string; dry_run: boolean; applied: boolean; warnings: string[];
  totals: { inserted: number; updated: number; unchanged: number; failed: number };
  tables: Array<{ table: string; label: string; inserted: number; updated: number; unchanged: number; failed: number; errors?: Array<{ key: Record<string, unknown>; error: string }>; skipped?: string }>;
}

// ---- small helpers ----

// Dark theme: the shared danger/warning text on a tinted badge is under 4.5:1, so lighten it here.
const DARK_TEXT = { danger: "dark:text-red-300", warning: "dark:text-amber-300", success: "dark:text-emerald-300" } as Record<string, string>;
function Badge({ tone, className, ...p }: Parameters<typeof BaseBadge>[0]) {
  return <BaseBadge tone={tone} className={cn(tone && DARK_TEXT[tone], className)} {...p} />;
}

const SEV_TONE = { critical: "danger", warning: "warning", info: "info" } as const;
const STATE_TONE: Record<string, "success" | "warning" | "danger" | "neutral"> = { up: "success", degraded: "warning", down: "danger", unknown: "neutral" };
const GROUPS: Array<[string, string]> = [["data", "Data"], ["telephony", "Phone system"], ["contact_center", "Contact center"], ["ai", "AI"], ["apps", "Apps"]];
const bytes = (n: number | undefined) => {
  if (!n) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
};
const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 100) : 0);
const ops = <T,>(tid: string, path: string, init?: { method?: string; body?: unknown }) => svc<T>("ops", `tenants/${tid}/${path}`, init);

function Dot({ tone }: { tone: "success" | "warning" | "danger" | "neutral" }) {
  return <span aria-hidden className={cn("inline-block h-2 w-2 shrink-0 rounded-full", tone === "success" ? "bg-success" : tone === "warning" ? "bg-warning" : tone === "danger" ? "bg-danger" : "bg-muted-fg/50")} />;
}

function Tile({ icon, label, value, sub, tone = "neutral" }: { icon: ReactNode; label: string; value: ReactNode; sub?: ReactNode; tone?: "success" | "warning" | "danger" | "neutral" }) {
  return (
    <Card className="p-4">
      <div className="flex items-start gap-3">
        <span className={cn("rounded-xl p-2", tone === "success" ? "bg-success/10 text-success" : tone === "warning" ? "bg-warning/10 text-warning" : tone === "danger" ? "bg-danger/10 text-danger" : "bg-muted text-muted-fg")}>{icon}</span>
        <div className="min-w-0">
          <div className="text-[12.5px] text-muted-fg">{label}</div>
          <div className="text-[17px] font-semibold tabular">{value}</div>
          {sub && <div className="mt-0.5 text-[12px] text-muted-fg">{sub}</div>}
        </div>
      </div>
    </Card>
  );
}

function download(name: string, blob: Blob) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---- Status ----

function StatusTab({ tid, st }: { tid: string; st: Status }) {
  const down = (st.services ?? []).filter((s) => s.state === "down" && !(s.optional && s.state === "down"));
  const firing = st.alerts_firing;
  const crit = firing.filter((a) => a.severity === "critical").length;
  const disk = st.disks?.[0];
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Tile icon={<BellRing className="h-4 w-4" />} label="Alerts firing" value={firing.length} tone={crit ? "danger" : firing.length ? "warning" : "success"}
          sub={firing.length ? `${crit} critical` : "Nothing needs attention"} />
        {st.services && <Tile icon={<ServerCog className="h-4 w-4" />} label="Services" value={`${st.services.filter((s) => s.state === "up").length} of ${st.services.length} up`}
          tone={down.length ? "danger" : st.services.some((s) => s.state === "degraded") ? "warning" : "success"} sub={down.length ? `Down: ${down.map((d) => d.label).join(", ")}` : `Checked ${relative(st.at)}`} />}
        {disk && <Tile icon={<HardDrive className="h-4 w-4" />} label="Free disk space" value={`${100 - pct(disk.total_bytes - disk.free_bytes, disk.total_bytes)}%`}
          tone={disk.free_bytes / disk.total_bytes < 0.05 ? "danger" : disk.free_bytes / disk.total_bytes < 0.15 ? "warning" : "success"} sub={`${bytes(disk.free_bytes)} of ${bytes(disk.total_bytes)}`} />}
        {st.backups && <Tile icon={<Archive className="h-4 w-4" />} label="Last good backup" value={st.backups.last_success ? relative(st.backups.last_success) : "None yet"}
          tone={!st.backups.configured ? "neutral" : st.backups.last_backup?.ok === false ? "danger" : "success"}
          sub={!st.backups.configured ? "Scheduled backups are not set up" : st.backups.last_backup?.ok === false ? `The last run failed ${relative(st.backups.last_backup.started_at)}` : st.backups.last_restore_ok ? `Restore drill passed ${relative(st.backups.last_restore_ok)}` : "No restore drill has passed yet"} />}
      </div>

      {firing.length > 0 && (
        <Card>
          <CardHeader title="Needs attention" />
          <ul className="divide-y divide-border" aria-label="Alerts firing">
            {firing.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center gap-2 px-5 py-2.5 text-[13px]">
                <Badge tone={SEV_TONE[a.severity]}>{word(a.severity)}</Badge>
                <span className="min-w-[12rem] flex-1">{a.summary}</span>
                <span className="text-muted-fg">since {relative(a.started_at)}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {st.standby && <StandbyCard s={st.standby} />}

      {st.services && (
        <Card>
          <CardHeader title="Services" description={`${st.hostname} · ZenConnect ${st.version}. Each service is checked every 15 seconds; /metrics on the appliance has the same figures for monitoring tools.`} />
          <div className="grid gap-x-6 gap-y-4 px-5 pb-5 md:grid-cols-2 xl:grid-cols-3">
            {GROUPS.map(([g, label]) => {
              const list = st.services!.filter((s) => s.group === g);
              if (!list.length) return null;
              return (
                <section key={g} aria-label={label}>
                  <h3 className="mb-1.5 text-[12px] font-semibold uppercase tracking-wide text-muted-fg">{label}</h3>
                  <ul className="space-y-1" aria-label={`${label} services`}>
                    {list.map((s) => (
                      <li key={s.name} data-service={s.name} data-state={s.state} className="flex items-center gap-2 text-[13px]">
                        <Dot tone={s.optional && s.state === "down" ? "neutral" : STATE_TONE[s.state] ?? "neutral"} />
                        <span className="min-w-0 flex-1 truncate" title={s.detail}>{s.label}</span>
                        <span className="text-[12px] text-muted-fg">{s.state === "up" ? `${Math.round(s.latency_ms)} ms` : s.optional && s.state === "down" ? "not running" : s.state}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              );
            })}
          </div>
        </Card>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="Lines and queues" />
          <ul className="divide-y divide-border text-[13px]" aria-label="Trunks and queues">
            {st.trunks.length === 0 && st.queues.length === 0 && <li className="px-5 py-3 text-muted-fg">No trunks or queue activity yet.</li>}
            {st.trunks.map((t) => (
              <li key={t.id} className="flex items-center gap-2 px-5 py-2">
                <Dot tone={t.state === "up" ? "success" : t.state === "down" || t.state === "failed" ? "danger" : "neutral"} />
                <span className="flex-1">Trunk {t.name}</span><span className="text-muted-fg">{word(t.state)}{t.detail ? `: ${t.detail}` : ""}</span>
              </li>
            ))}
            {st.queues.map((q) => (
              <li key={q.id} className="flex items-center gap-2 px-5 py-2">
                <Dot tone={q.below_target?.length || (q.waiting > 0 && q.agents_logged_in === 0) ? "warning" : "success"} />
                <span className="flex-1">Queue {q.name}</span>
                <span className="text-muted-fg">{q.waiting} waiting · {q.agents_logged_in} agents</span>
              </li>
            ))}
          </ul>
        </Card>
        <Card>
          <CardHeader title="Connected systems and AI" />
          <ul className="divide-y divide-border text-[13px]" aria-label="Connections and AI providers">
            {st.connectors.length === 0 && st.ai_providers.length === 0 && <li className="px-5 py-3 text-muted-fg">No connections or AI keys yet.</li>}
            {st.connectors.map((c) => (
              <li key={c.id} className="flex items-center gap-2 px-5 py-2">
                <Dot tone={c.status === "ok" ? "success" : c.status === "unchecked" ? "neutral" : "danger"} />
                <span className="flex-1">{c.name}</span><span className="text-muted-fg">{c.status.replace(/_/g, " ")}</span>
              </li>
            ))}
            {st.ai_providers.map((p) => (
              <li key={p.id} className="flex items-center gap-2 px-5 py-2">
                <Dot tone={p.status === "ok" ? "success" : p.status === "failed" ? "danger" : "neutral"} />
                <span className="flex-1">{p.name} <span className="text-muted-fg">({p.provider})</span></span><span className="text-muted-fg">{p.status}</span>
              </li>
            ))}
          </ul>
        </Card>
      </div>

      {st.site && (st.postgres || st.certificates) && (
        <div className="grid gap-4 lg:grid-cols-2">
          {st.postgres && st.nats && (
            <Card>
              <CardHeader title="Data stores" />
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 px-5 pb-5 text-[13px]">
                <dt className="text-muted-fg">Database</dt><dd>{st.postgres.up ? `${st.postgres.connections} of ${st.postgres.max_connections} connections · ${bytes(st.postgres.size_bytes)}` : "not answering"}</dd>
                <dt className="text-muted-fg">Event bus</dt><dd>{st.nats.up ? `${st.nats.connections} clients · ${bytes(st.nats.storage_used)} of ${bytes(st.nats.storage_reserved)} stored` : "not answering"}</dd>
              </dl>
            </Card>
          )}
          {st.certificates && (
            <Card>
              <CardHeader title="Certificates" />
              <ul className="divide-y divide-border text-[13px]" aria-label="Certificates">
                {st.certificates.length === 0 && <li className="px-5 py-3 text-muted-fg">No certificates found.</li>}
                {st.certificates.map((c) => {
                  const days = Math.floor((Date.parse(c.not_after) - Date.now()) / 86_400_000);
                  return (
                    <li key={c.name} className="flex items-center gap-2 px-5 py-2">
                      <Dot tone={c.error || days < 0 ? "danger" : days <= 30 ? "warning" : "success"} />
                      <span className="flex-1 font-mono text-[12.5px]">{c.name}</span>
                      <span className="text-muted-fg">{c.error ? c.error : days < 0 ? "expired" : `${days} days left`}</span>
                    </li>
                  );
                })}
              </ul>
            </Card>
          )}
        </div>
      )}
      {st.site && <SupportBundle tid={tid} />}
    </div>
  );
}

function SupportBundle({ tid }: { tid: string }) {
  const [busy, setBusy] = useState(false);
  const get = async () => {
    setBusy(true);
    try {
      const res = await fetch(`/api/v1/svc/ops/tenants/${tid}/system/support-bundle`, { credentials: "same-origin", headers: { "X-Requested-With": "zenconnect" } });
      if (!res.ok) throw new Error(String(res.status));
      const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "zenconnect-support.tar.gz";
      download(name, await res.blob());
      toast.success("Support bundle downloaded");
    } catch {
      toast.error("The support bundle could not be made. Try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card className="flex flex-wrap items-center gap-4 p-5">
      <span className="rounded-xl bg-muted p-2.5 text-muted-fg"><LifeBuoy className="h-5 w-5" aria-hidden /></span>
      <div className="min-w-0 flex-1">
        <h2 className="text-[15px] font-semibold">Support bundle</h2>
        <p className="text-[13px] text-muted-fg">Health, alerts, metrics and recent warnings to send to support. Passwords, keys, phone numbers, e-mail addresses, names and conversation text are removed; settings are counted, not copied.</p>
      </div>
      <Button variant="secondary" loading={busy} onClick={get}><Download className="h-4 w-4" />Download</Button>
    </Card>
  );
}

// ---- Alerts ----

const KINDS = [
  { value: "email", label: "E-mail" }, { value: "teams", label: "Microsoft Teams" }, { value: "snmp", label: "SNMP trap" }, { value: "syslog", label: "Syslog" },
];
const SEVS = [{ value: "info", label: "Info and up" }, { value: "warning", label: "Warning and up" }, { value: "critical", label: "Critical only" }];
/** What became of a message. Teams, SNMP and syslog messages are only written down. */
const SENT: Record<Notification["status"], { label: string; tone: "success" | "info" | "danger" | "neutral" }> = {
  queued: { label: "Waiting to be sent", tone: "info" }, sent: { label: "Sent", tone: "success" },
  failed: { label: "Not sent", tone: "danger" }, mocked: { label: "Recorded only", tone: "neutral" },
};
const TARGET_HINT: Record<string, string> = { email: "noc@example.com", teams: "https://… (workflow or incoming webhook)", snmp: "snmp-manager.example.com:162", syslog: "siem.example.com:514" };

function ChannelDialog({ tid, open, onClose, site }: { tid: string; open: boolean; onClose: () => void; site: boolean }) {
  const qc = useQueryClient();
  const [kind, setKind] = useState("email");
  const [name, setName] = useState("");
  const [target, setTarget] = useState("");
  const [sev, setSev] = useState("warning");
  const [forSite, setForSite] = useState(false);
  const save = useMutation({
    mutationFn: () => ops(tid, `system/channels${forSite ? "?scope=site" : ""}`, { method: "POST", body: { kind, name, target, min_severity: sev } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["ops", tid, "channels"] });
      toast.success("Channel added");
      setName(""); setTarget("");
      onClose();
    },
  });
  const err = (f: string) => (save.error instanceof ApiError ? save.error.fieldError(f) : undefined);
  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()} title="Add an alert channel"
      description="E-mail alerts are sent through the company's mail account (SMTP & email). Microsoft Teams, SNMP and syslog alerts are recorded only."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={save.isPending} onClick={() => save.mutate()}>Add channel</Button></>}>
      <div className="space-y-3">
        <div>
          <label htmlFor="ch-kind" className="mb-1 block text-[13px] font-medium">Kind</label>
          <Select id="ch-kind" value={kind} onValueChange={setKind} options={KINDS} />
        </div>
        <div>
          <label htmlFor="ch-name" className="mb-1 block text-[13px] font-medium">Name</label>
          <Input id="ch-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Network operations" aria-invalid={!!err("name")} aria-describedby={err("name") ? "ch-name-err" : undefined} />
          {err("name") && <p id="ch-name-err" className="mt-1 text-[12px] text-danger">{err("name")}</p>}
        </div>
        <div>
          <label htmlFor="ch-target" className="mb-1 block text-[13px] font-medium">{kind === "email" ? "E-mail address" : kind === "teams" ? "Webhook address" : "Host and port"}</label>
          <Input id="ch-target" value={target} onChange={(e) => setTarget(e.target.value)} placeholder={TARGET_HINT[kind]} aria-invalid={!!err("target")} aria-describedby={err("target") ? "ch-target-err" : undefined} />
          {err("target") && <p id="ch-target-err" className="mt-1 text-[12px] text-danger">{err("target")}</p>}
          {kind !== "email" && <p className="mt-1 text-[12px] text-muted-fg">Recorded only: each alert is written as it would be sent and kept here, but nothing is sent.</p>}
          {kind === "teams" && <p className="mt-1 text-[12px] text-muted-fg">The address is a secret: it is stored and never shown again.</p>}
        </div>
        <div>
          <label htmlFor="ch-sev" className="mb-1 block text-[13px] font-medium">Which alerts</label>
          <Select id="ch-sev" value={sev} onValueChange={setSev} options={SEVS} />
        </div>
        {site && (
          <div className="flex items-center gap-2">
            <Switch id="ch-site" checked={forSite} onCheckedChange={setForSite} />
            <label htmlFor="ch-site" className="text-[13px]">Appliance alerts (services, disk, backups, licence) instead of this company's</label>
          </div>
        )}
        {save.error && !err("name") && !err("target") && <p className="text-[13px] text-danger" role="alert">{errorText(save.error)}</p>}
      </div>
    </Dialog>
  );
}

function AlertsTab({ tid, admin, site }: { tid: string; admin: boolean; site: boolean }) {
  const qc = useQueryClient();
  const [state, setState] = useState("firing");
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<Channel | null>(null);
  const list = useQuery({ queryKey: ["ops", tid, "alerts", state], queryFn: () => ops<{ items: Alert[] }>(tid, `system/alerts${state === "all" ? "" : `?state=${state}`}`), refetchInterval: 15_000 });
  const rules = useQuery({ queryKey: ["ops", tid, "rules"], queryFn: () => ops<{ items: Rule[] }>(tid, "system/alert-rules"), staleTime: 300_000 });
  const chans = useQuery({ queryKey: ["ops", tid, "channels"], queryFn: () => ops<{ items: Channel[] }>(tid, "system/channels"), enabled: admin });
  const notes = useQuery({ queryKey: ["ops", tid, "notifications"], queryFn: () => ops<{ items: Notification[] }>(tid, "system/notifications"), enabled: admin });
  const ack = useMutation({
    mutationFn: (id: number) => ops(tid, `system/alerts/${id}/ack`, { method: "POST" }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ["ops", tid, "alerts"] }); toast.success("Alert acknowledged"); },
    onError: (e) => toast.error(errorText(e)),
  });
  const toggle = useMutation({
    mutationFn: (c: Channel) => ops(tid, `system/channels/${c.id}`, { method: "PATCH", body: { enabled: !c.enabled } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["ops", tid, "channels"] }),
    onError: (e) => toast.error(errorText(e)),
  });
  const remove = useMutation({
    mutationFn: (c: Channel) => ops(tid, `system/channels/${c.id}`, { method: "DELETE" }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ["ops", tid, "channels"] }); setRemoving(null); toast.success("Channel removed"); },
    onError: (e) => toast.error(errorText(e)),
  });
  const ruleTitle = useMemo(() => new Map((rules.data?.items ?? []).map((r) => [r.id, r.title])), [rules.data]);
  const items = list.data?.items ?? [];
  return (
    <div className="space-y-4">
      <Card>
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-5 py-3">
          <h2 className="mr-auto text-[15px] font-semibold">Alerts</h2>
          <div className="w-44">
            <label htmlFor="alert-state" className="sr-only">Show</label>
            <Select id="alert-state" value={state} onValueChange={setState} className="h-8 text-[13px]"
              options={[{ value: "firing", label: "Firing now" }, { value: "resolved", label: "Resolved" }, { value: "all", label: "All" }]} />
          </div>
        </div>
        {list.isLoading ? <div className="p-5"><Skeleton className="h-20" /></div> : items.length === 0 ? (
          <EmptyState icon={<CheckCircle2 />} title={state === "firing" ? "No alerts firing" : "No alerts"} description="Every check is within its limits." />
        ) : (
          <ul className="divide-y divide-border" aria-label="Alert list">
            {items.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-3 text-[13px]" data-rule={a.rule}>
                <Badge tone={a.state === "resolved" ? "neutral" : SEV_TONE[a.severity]}>{a.state === "resolved" ? "resolved" : a.severity}</Badge>
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{a.summary}</div>
                  <div className="text-[12px] text-muted-fg">
                    {ruleTitle.get(a.rule) ?? a.rule} · started {dateTime(a.started_at)}{a.resolved_at ? ` · resolved ${dateTime(a.resolved_at)}` : ""}
                    {a.acked_at ? ` · acknowledged ${relative(a.acked_at)}` : ""}{!a.tenant_id ? " · appliance" : ""}
                  </div>
                </div>
                {a.state === "firing" && !a.acked_at && <Button size="sm" variant="secondary" loading={ack.isPending && ack.variables === a.id} onClick={() => ack.mutate(a.id)}>Acknowledge</Button>}
              </li>
            ))}
          </ul>
        )}
      </Card>

      {admin && (
        <Card>
          <CardHeader title="Where alerts go" description="E-mail alerts are sent through the company's mail account (SMTP & email). Microsoft Teams, SNMP and syslog alerts are recorded only: written as they would be sent and kept below."
            action={<Button size="sm" onClick={() => setAdding(true)}>Add channel</Button>} />
          {(chans.data?.items ?? []).length === 0 ? <p className="px-5 pb-5 text-[13px] text-muted-fg">No channels yet. Alerts still show here and on System status.</p> : (
            <ul className="divide-y divide-border border-t border-border" aria-label="Alert channels">
              {chans.data!.items.map((c) => (
                <li key={c.id} className="flex flex-wrap items-center gap-3 px-5 py-2.5 text-[13px]">
                  <Badge>{KINDS.find((k) => k.value === c.kind)?.label ?? c.kind}</Badge>
                  <span className="min-w-0 flex-1"><span className="font-medium">{c.name}</span> <span className="text-muted-fg">{c.target || c.target_hint}{!c.tenant_id ? " · appliance alerts" : ""}{!c.configured ? " · webhook not entered" : ""}</span></span>
                  {c.delivery === "mocked" && <span className="text-muted-fg">recorded only</span>}
                  <span className="text-muted-fg">{SEVS.find((s) => s.value === c.min_severity)?.label}</span>
                  <Switch checked={c.enabled} onCheckedChange={() => toggle.mutate(c)} id={`ch-${c.id}`} />
                  <label htmlFor={`ch-${c.id}`} className="sr-only">{c.enabled ? `Pause ${c.name}` : `Turn on ${c.name}`}</label>
                  <Button size="iconSm" variant="ghost" aria-label={`Remove ${c.name}`} onClick={() => setRemoving(c)}><Trash2 className="h-4 w-4" /></Button>
                </li>
              ))}
            </ul>
          )}
          {(notes.data?.items ?? []).length > 0 && (
            <details className="border-t border-border px-5 py-3 text-[13px]">
              <summary className="cursor-pointer font-medium">Messages written ({notes.data!.items.length})</summary>
              <ul className="mt-2 space-y-2" aria-label="Messages written">
                {notes.data!.items.slice(0, 20).map((n) => (
                  <li key={n.id} className="rounded-lg border border-border p-2.5">
                    <div className="mb-1 text-[12px] text-muted-fg">{dateTime(n.created_at)} · {n.channel || n.kind} · {n.transition} · <Badge tone={SENT[n.status]?.tone}>{SENT[n.status]?.label ?? n.status}</Badge></div>
                    {n.error && <p className="mb-1 text-[12px]">{n.error}</p>}
                    <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[11.5px]" tabIndex={0}>{n.rendered}</pre>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </Card>
      )}

      <Card>
        <CardHeader title={`Alert rules (${rules.data?.items.length ?? 0})`} description="Every rule, when it fires and what to do. The same list is in docs/ops/alerts.md." />
        <div className="overflow-x-auto">
          <Table>
            <thead><tr><Th>Rule</Th><Th>Severity</Th><Th>When</Th><Th>Holds for</Th></tr></thead>
            <tbody>
              {(rules.data?.items ?? []).map((r) => (
                <tr key={r.id}>
                  <Td><div className="font-medium">{r.title}</div><div className="font-mono text-[11.5px] text-muted-fg">{r.id}</div></Td>
                  <Td><Badge tone={SEV_TONE[r.severity as keyof typeof SEV_TONE] ?? "neutral"}>{word(r.severity)}</Badge></Td>
                  <Td className="min-w-[16rem] text-[12.5px]">{r.when}<div className="mt-0.5 text-muted-fg">{r.action}</div></Td>
                  <Td className="whitespace-nowrap text-muted-fg">{r.for}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      </Card>
      <ChannelDialog tid={tid} open={adding} onClose={() => setAdding(false)} site={site} />
      <ConfirmDelete open={!!removing} title="Remove this channel?" description={`${removing?.name ?? ""} will no longer receive alerts.`} busy={remove.isPending}
        onCancel={() => setRemoving(null)} onConfirm={() => removing && remove.mutate(removing)} action="Remove" />
    </div>
  );
}

// ---- Logs ----

function LogsTab({ tid }: { tid: string }) {
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const [service, setService] = useState("all");
  const [level, setLevel] = useState("warn");
  const params = new URLSearchParams({ limit: "200", level });
  if (q) params.set("q", q);
  if (service !== "all") params.set("service", service);
  const res = useQuery({ queryKey: ["ops", tid, "logs", params.toString()], queryFn: () => ops<{ items: LogLine[]; services: string[]; stats: { days: number; retention_days: number } }>(tid, `system/logs?${params}`) });
  const lines = res.data?.items ?? [];
  return (
    <Card>
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-5 py-3">
        <form className="relative w-full max-w-[16rem]" onSubmit={(e) => { e.preventDefault(); setQ(text.trim()); }}>
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" />
          <Input value={text} onChange={(e) => setText(e.target.value)} onBlur={() => setQ(text.trim())} placeholder="Search the logs" className="h-8 pl-9 text-[13px]" aria-label="Search the logs" />
        </form>
        <div className="w-44">
          <label htmlFor="log-service" className="sr-only">Service</label>
          <Select id="log-service" value={service} onValueChange={setService} className="h-8 text-[13px]"
            options={[{ value: "all", label: "Every service" }, ...(res.data?.services ?? []).map((s) => ({ value: s, label: s }))]} />
        </div>
        <div className="w-40">
          <label htmlFor="log-level" className="sr-only">Level</label>
          <Select id="log-level" value={level} onValueChange={setLevel} className="h-8 text-[13px]"
            options={[{ value: "error", label: "Errors" }, { value: "warn", label: "Warnings and errors" }, { value: "info", label: "Info and up" }, { value: "debug", label: "Everything" }]} />
        </div>
        <span className="ml-auto text-[12px] text-muted-fg">Kept {res.data?.stats.retention_days ?? 7} days on the appliance; secrets are removed as lines arrive.</span>
      </div>
      {res.isLoading ? <div className="p-5"><Skeleton className="h-40" /></div> : lines.length === 0 ? (
        <EmptyState icon={<Activity />} title="No lines match" description="Central logs need the logging override (deploy/compose/docker-compose.logging.yml)." />
      ) : (
        <ol className="max-h-[32rem] divide-y divide-border overflow-auto font-mono text-[12px]" aria-label="Log lines" tabIndex={0}>
          {lines.map((l, i) => (
            <li key={i} className="flex gap-3 px-5 py-1.5">
              <span className="shrink-0 text-muted-fg">{dateTime(l.at)}</span>
              <span className={cn("w-12 shrink-0 uppercase", l.level === "error" ? "text-danger" : l.level === "warn" ? "text-warning" : "text-muted-fg")}>{l.level}</span>
              <span className="w-28 shrink-0 truncate">{l.service}</span>
              <span className="min-w-0 flex-1 break-all">{l.message}</span>
            </li>
          ))}
        </ol>
      )}
    </Card>
  );
}

// ---- Backups ----

const RUN_KIND: Record<BackupRun["kind"], string> = { backup: "Backup", restore_test: "Restore drill", takeover: "Takeover by the standby server", restore: "Server restored from a backup" };
const RESTORE_STEP: Record<string, string> = { unpack: "unpack", stop: "stop services", files: "files", database: "database", checks: "checks", start: "start services" };
const span = (ms = 0) => { const s = Math.max(1, Math.round(ms / 1000)); return s < 120 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`; };
/** The parts of a restore with their times, from zenctl's report. */
function RestoreSteps({ report }: { report?: BackupRun["report"] }) {
  const steps = (report?.steps ?? []) as { name: string; seconds: number }[];
  if (!Array.isArray(steps) || steps.length === 0) return null;
  return <div className="mt-0.5 text-[12px] text-muted-fg">{steps.map((s) => `${RESTORE_STEP[s.name] ?? s.name} ${Math.round(s.seconds)} s`).join(", ")}</div>;
}

function BackupsTab({ tid }: { tid: string }) {
  const res = useQuery({ queryKey: ["ops", tid, "backups"], queryFn: () => ops<{ summary: Status["backups"]; runs: BackupRun[]; status_dir_mounted: boolean }>(tid, "system/backups") });
  const runs = res.data?.runs ?? [];
  const sum = res.data?.summary;
  const drill = sum?.last_restore_test;
  const recovery = sum?.last_recovery;
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Tile icon={<Archive className="h-4 w-4" />} label="Last backup" value={sum?.last_backup ? relative(sum.last_backup.started_at) : "None"}
          tone={!sum?.last_backup ? "neutral" : sum.last_backup.ok ? "success" : "danger"} sub={sum?.last_backup ? (sum.last_backup.ok ? `${bytes(sum.last_backup.size_bytes)}, encrypted` : `Failed: ${sum.last_backup.error}`) : "Set up scheduled backups (runbook below)"} />
        <Tile icon={<RotateCcw className="h-4 w-4" />} label="Last restore drill" value={drill ? relative(drill.started_at) : "None"}
          tone={!drill ? "neutral" : drill.ok ? "success" : "danger"} sub={drill ? (drill.ok ? `Restored and checked in ${span(drill.duration_ms)} (target ${Number(drill.report?.target_minutes ?? 120)} min)` : `Failed: ${drill.error}`) : "Runs monthly once backups are set up"} />
        <Tile icon={<Timer className="h-4 w-4" />} label="Time to recover the server" value={recovery ? span(recovery.duration_ms) : "Not measured"} tone={recovery ? "success" : "neutral"}
          sub={recovery ? `Whole server restored ${relative(recovery.started_at)}, calls possible after this time` : "Restore a backup onto a spare server twice a year"} />
        <Tile icon={<ShieldCheck className="h-4 w-4" />} label="Where backups go" value="Your storage" sub="Daily, encrypted, kept 7 days and 3 months" />
      </div>
      <Card>
        <CardHeader title="Runs" description="Backups, restore drills, restores and takeovers reported by the appliance. Took is how long a restore needed, or how long nobody could call. A failed or missing backup raises an alert. Setting up, and restoring onto new hardware: docs/runbooks/backup-restore.md." />
        {runs.length === 0 ? <EmptyState icon={<Database />} title="No scheduled backup has run yet" description="Write /opt/zenconnect/backup-policy.json and turn on the zenconnect-backup and zenconnect-restore-test timers." /> : (
          <div className="overflow-x-auto">
            <Table aria-label="Backup runs">
              <thead><tr><Th>When</Th><Th>What</Th><Th>Result</Th><Th>File</Th><Th>Took</Th></tr></thead>
              <tbody>
                {runs.map((r) => (
                  <tr key={r.id}>
                    <Td className="whitespace-nowrap text-muted-fg">{dateTime(r.started_at)}</Td>
                    <Td>{RUN_KIND[r.kind]}</Td>
                    <Td>{r.ok ? <Badge tone="success">passed</Badge> : <Badge tone="danger">failed</Badge>}{r.error && <div className="mt-0.5 text-[12px] text-danger">{r.error}</div>}
                      {r.kind === "takeover" && <div className="mt-0.5 text-[12px] text-muted-fg">From {String(r.report?.from ?? "?")} to {String(r.report?.to ?? "?")}, {TAKEOVER_REASON[String(r.report?.reason)] ?? "started"}</div>}
                      {r.kind === "restore_test" && r.ok && r.report && <div className="mt-0.5 text-[12px] text-muted-fg">{String(r.report.tables ?? "?")} tables, {String(r.report.rows_counted ?? 0)} rows checked</div>}
                      {(r.kind === "restore_test" || r.kind === "restore") && <RestoreSteps report={r.report} />}</Td>
                    <Td className="font-mono text-[12px]">{r.file_name}{r.size_bytes ? <span className="block text-muted-fg">{bytes(r.size_bytes)}{r.encrypted ? " · encrypted" : ""}</span> : null}</Td>
                    <Td className="whitespace-nowrap text-muted-fg">{r.duration_ms ? span(r.duration_ms) : ""}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}
      </Card>
    </div>
  );
}

// ---- Licence ----

const RES_LABEL: Record<string, string> = { agents: "Agents", ai_agents: "AI agents", channels: "Messaging channels" };
const LIC_STATE: Record<LicenceStatus["state"], { label: string; tone: "success" | "warning" | "danger" | "neutral" }> = {
  unlicensed: { label: "No licence installed", tone: "warning" }, valid: { label: "Licensed", tone: "success" }, warning: { label: "Needs attention soon", tone: "warning" },
  grace: { label: "Expired or over a limit: warnings only", tone: "danger" }, restricted: { label: "Nothing more can be added", tone: "danger" },
};

function LicenceTab({ tid, admin }: { tid: string; admin: boolean }) {
  const qc = useQueryClient();
  const file = useRef<HTMLInputElement>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const res = useQuery({ queryKey: ["ops", tid, "licence"], queryFn: () => ops<LicenceView>(tid, "system/licence") });
  const install = useMutation({
    mutationFn: async (f: File) => ops(tid, "system/licence", { method: "POST", body: JSON.parse(await f.text()) }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ["ops", tid] }); toast.success("Licence installed"); },
    onError: (e) => toast.error(e instanceof SyntaxError ? "That file is not a licence file." : errorText(e)),
  });
  const remove = useMutation({
    mutationFn: (id: string) => ops(tid, `system/licence/${id}`, { method: "DELETE" }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ["ops", tid] }); setRemoving(null); toast.success("Licence removed"); },
    onError: (e) => toast.error(errorText(e)),
  });
  if (res.isLoading || !res.data) return <Skeleton className="h-64" />;
  const { status: st, history, appliance_id } = res.data;
  const s = LIC_STATE[st.state];
  const active = history.find((h) => !h.removed_at);
  return (
    <div className="space-y-4">
      <Card className="p-5" data-testid="licence-status">
        <div className="flex flex-wrap items-start gap-4">
          <span className={cn("rounded-xl p-2.5", s.tone === "success" ? "bg-success/10 text-success" : s.tone === "danger" ? "bg-danger/10 text-danger" : "bg-warning/10 text-warning")}>
            {s.tone === "success" ? <ShieldCheck className="h-5 w-5" aria-hidden /> : <AlertTriangle className="h-5 w-5" aria-hidden />}
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-[15px] font-semibold">{s.label}</h2>
            <p className="text-[13px] text-muted-fg">
              {st.licence ? `${st.licence.customer} · licence ${st.licence.id} · valid until ${new Date(st.licence.expires_at).toLocaleDateString("en-GB", { timeZone: displayZone(), day: "numeric", month: "long", year: "numeric" })}` : "ZenConnect runs as an evaluation until the licence file from your supplier is installed."}
            </p>
            <p className="mt-1 text-[12.5px] font-medium">Calls, chats and AI conversations are never stopped by the licence.</p>
          </div>
          {admin && (
            <>
              <input ref={file} type="file" accept=".lic,.json,application/json" className="sr-only" aria-label="Licence file" tabIndex={-1}
                onChange={(e) => { const f = e.target.files?.[0]; if (f) install.mutate(f); e.target.value = ""; }} />
              <Button loading={install.isPending} onClick={() => file.current?.click()}><Upload className="h-4 w-4" />Install licence file</Button>
            </>
          )}
        </div>
        {st.warnings.length > 0 && (
          <ul className="mt-4 space-y-1.5" aria-label="Licence warnings">
            {st.warnings.map((w) => (
              <li key={w.code + (w.resource ?? "")} className={cn("rounded-lg px-3 py-2 text-[13px]", w.severity === "critical" ? "bg-danger/10 text-danger" : "bg-warning/10 text-fg")}>{w.message}</li>
            ))}
          </ul>
        )}
      </Card>
      <Card>
        <CardHeader title="What is in use" />
        <div className="grid gap-4 px-5 pb-5 sm:grid-cols-3" aria-label="Licence usage">
          {Object.keys(RES_LABEL).map((r) => {
            const used = st.usage[r] ?? 0;
            const lim = st.limits[r];
            const p = lim ? Math.min(100, pct(used, lim)) : 0;
            return (
              <div key={r}>
                <div className="flex justify-between text-[13px]"><span>{RES_LABEL[r]}</span><span className="tabular">{used}{lim !== undefined ? ` of ${lim}` : ""}</span></div>
                <div className="mt-1.5 h-2 rounded-full bg-muted" role="progressbar" aria-label={`${RES_LABEL[r]} in use`} aria-valuenow={used} aria-valuemin={0} aria-valuemax={lim ?? used}>
                  <div className={cn("h-2 rounded-full", used > (lim ?? Infinity) ? "bg-danger" : p >= 90 ? "bg-warning" : "bg-primary")} style={{ width: `${lim ? p : 0}%` }} />
                </div>
                {!st.can_add[r] && <div className="mt-1 text-[12px] text-danger">No more can be added until a new licence is installed.</div>}
              </div>
            );
          })}
        </div>
      </Card>
      <Card>
        <CardHeader title="This appliance" description="Give this id to your supplier when you order a licence." />
        <div className="flex flex-wrap items-center gap-3 px-5 pb-5 text-[13px]">
          <code className="rounded bg-muted px-2 py-1 font-mono text-[12.5px]">{appliance_id || "unknown"}</code>
          {active && admin && <Button size="sm" variant="outlineDanger" onClick={() => setRemoving(active.id)}>Remove licence</Button>}
        </div>
      </Card>
      <ConfirmDelete open={!!removing} title="Remove the licence?" description="ZenConnect goes back to evaluation. Calls and existing settings are not affected." busy={remove.isPending}
        onCancel={() => setRemoving(null)} onConfirm={() => removing && remove.mutate(removing)} action="Remove" />
    </div>
  );
}

// ---- Change history ----

const OP_LABEL = { insert: "Added", update: "Changed", delete: "Removed" } as const;
const show = (v: unknown) => (v === null || v === undefined ? "empty" : typeof v === "object" ? JSON.stringify(v) : String(v));

function ChangeDetail({ c }: { c: Change }) {
  const cols = c.op === "update" ? c.changed : Object.keys(c.new ?? c.old ?? {}).filter((k) => !["tenant_id", "created_at", "updated_at"].includes(k));
  return (
    <div className="overflow-x-auto">
      <Table aria-label="What changed">
        <thead><tr><Th>Setting</Th>{c.op !== "insert" && <Th>Before</Th>}{c.op !== "delete" && <Th>After</Th>}</tr></thead>
        <tbody>
          {cols.map((k) => (
            <tr key={k}>
              <Td className="font-mono text-[12px]">{k}</Td>
              {c.op !== "insert" && <Td className="max-w-[16rem] break-words text-[12.5px]">{show(c.old?.[k])}</Td>}
              {c.op !== "delete" && <Td className="max-w-[16rem] break-words text-[12.5px]">{show(c.new?.[k])}</Td>}
            </tr>
          ))}
        </tbody>
      </Table>
    </div>
  );
}

function HistoryTab({ tid }: { tid: string }) {
  const qc = useQueryClient();
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const [area, setArea] = useState("all");
  const [open, setOpen] = useState<Change | null>(null);
  const tables = useQuery({ queryKey: ["ops", tid, "cfg-tables"], queryFn: () => ops<{ items: TableInfo[] }>(tid, "config/tables"), staleTime: 300_000 });
  const params = new URLSearchParams({ limit: "100" });
  if (q) params.set("q", q);
  if (area !== "all") params.set("area", area);
  const list = useQuery({ queryKey: ["ops", tid, "changes", params.toString()], queryFn: () => ops<{ items: Change[] }>(tid, `config/changes?${params}`) });
  const revert = useMutation({
    mutationFn: (id: number) => ops<{ change_id: number }>(tid, `config/changes/${id}/revert`, { method: "POST" }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ["ops", tid, "changes"] }); setOpen(null); toast.success("Change reverted"); },
    onError: (e) => toast.error(errorText(e)),
  });
  const areas = [...new Set((tables.data?.items ?? []).map((t) => t.area))].sort();
  const items = list.data?.items ?? [];
  return (
    <Card>
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-5 py-3">
        <form className="relative w-full max-w-[16rem]" onSubmit={(e) => { e.preventDefault(); setQ(text.trim()); }}>
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" />
          <Input value={text} onChange={(e) => setText(e.target.value)} onBlur={() => setQ(text.trim())} placeholder="Search changes" className="h-8 pl-9 text-[13px]" aria-label="Search changes" />
        </form>
        <div className="w-48">
          <label htmlFor="cfg-area" className="sr-only">Area</label>
          <Select id="cfg-area" value={area} onValueChange={setArea} className="h-8 text-[13px]" options={[{ value: "all", label: "Every area" }, ...areas.map((a) => ({ value: a, label: a }))]} />
        </div>
        <span className="ml-auto text-[12px] text-muted-fg">Every settings change, kept 400 days. Secrets are never kept.</span>
      </div>
      {list.isLoading ? <div className="p-5"><Skeleton className="h-40" /></div> : items.length === 0 ? (
        <EmptyState icon={<History />} title="No changes yet" description="Changes to lines, call rules, queues, IVR, AI agents, integrations and other settings show here." />
      ) : (
        <ul className="divide-y divide-border" aria-label="Settings changes">
          {items.map((c) => (
            <li key={c.id}>
              <button type="button" onClick={() => setOpen(c)} className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-5 py-2.5 text-left text-[13px] hover:bg-subtle/60">
                <span className="w-28 shrink-0 text-muted-fg">{dateTime(c.at)}</span>
                <span className="min-w-0 flex-1">
                  <span className="font-medium">{OP_LABEL[c.op]} {c.label.toLowerCase()}{c.name ? `: ${c.name}` : ""}</span>
                  {c.op === "update" && <span className="text-muted-fg"> ({c.changed.join(", ").replace(/_/g, " ")})</span>}
                </span>
                <span className="text-muted-fg">{c.actor_name ?? (c.actor_id ? "Removed user" : c.import_id ? "Import" : c.actor_app ? `System (${c.actor_app})` : "System")}</span>
                {c.revert_of && <Badge>revert</Badge>}
                {c.reverted_by && <Badge tone="warning">reverted</Badge>}
              </button>
            </li>
          ))}
        </ul>
      )}
      <Dialog open={!!open} onOpenChange={(v) => !v && setOpen(null)} wide
        title={open ? `${OP_LABEL[open.op]} ${open.label.toLowerCase()}${open.name ? `: ${open.name}` : ""}` : ""}
        description={open ? `${dateTime(open.at)} by ${open.actor_name ?? (open.import_id ? "an import" : "the system")}` : undefined}
        footer={open && !open.reverted_by ? (
          <><Button variant="secondary" onClick={() => setOpen(null)}>Close</Button>
            <Button loading={revert.isPending} onClick={() => revert.mutate(open.id)}><RotateCcw className="h-4 w-4" />Revert this change</Button></>
        ) : undefined}>
        {open && <ChangeDetail c={open} />}
      </Dialog>
    </Card>
  );
}

// ---- Export and import ----

function TransferTab({ tid }: { tid: string }) {
  const qc = useQueryClient();
  const file = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState<{ name: string; body: string } | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [exporting, setExporting] = useState(false);
  const run = useMutation({
    mutationFn: async (dry: boolean) => {
      const res = await fetch(`/api/v1/svc/ops/tenants/${tid}/config/import?dry_run=${dry ? 1 : 0}&strict=1`, {
        method: "POST", credentials: "same-origin",
        // Sent as bytes, so the checksum is over exactly what was exported.
        headers: { "X-Requested-With": "zenconnect", "Content-Type": "application/octet-stream", Accept: "application/json" },
        body: picked!.body,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new ApiError(res.status, data?.code ?? "error", data?.title ?? res.statusText, data?.detail);
      return data as ImportResult;
    },
    onSuccess: (r) => {
      setResult(r);
      if (r.applied) { void qc.invalidateQueries(); toast.success("Settings imported"); }
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const doExport = async () => {
    setExporting(true);
    try {
      const res = await fetch(`/api/v1/svc/ops/tenants/${tid}/config/export`, { credentials: "same-origin", headers: { "X-Requested-With": "zenconnect" } });
      if (!res.ok) throw new Error(String(res.status));
      download(`zenconnect-settings-${new Date().toISOString().slice(0, 10)}.json`, await res.blob());
    } catch {
      toast.error("The export could not be made. Try again.");
    } finally {
      setExporting(false);
    }
  };
  const changed = result ? result.tables.filter((t) => t.inserted || t.updated || t.failed || t.skipped) : [];
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card className="p-5">
        <h2 className="text-[15px] font-semibold">Export settings</h2>
        <p className="mt-1 text-[13px] text-muted-fg">Lines, call rules, queues, IVR flows, AI agents, integrations and other settings of this company, as one file. Passwords and keys are never included; people and extensions stay on each appliance.</p>
        <Button className="mt-4" variant="secondary" loading={exporting} onClick={doExport}><Download className="h-4 w-4" />Download settings</Button>
      </Card>
      <Card className="p-5">
        <h2 className="text-[15px] font-semibold">Import settings</h2>
        <p className="mt-1 text-[13px] text-muted-fg">From another appliance (for example from test to production). Items are added or updated by their id, nothing is deleted, and a check runs first: nothing changes until you apply it.</p>
        <input ref={file} type="file" accept=".json,application/json" className="sr-only" aria-label="Settings file" tabIndex={-1}
          onChange={async (e) => { const f = e.target.files?.[0]; if (f) { setPicked({ name: f.name, body: await f.text() }); setResult(null); } e.target.value = ""; }} />
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button variant="secondary" onClick={() => file.current?.click()}><Upload className="h-4 w-4" />Choose file</Button>
          {picked && <span className="text-[13px]">{picked.name}</span>}
          {picked && <Button loading={run.isPending && run.variables === true} onClick={() => run.mutate(true)}>Check</Button>}
          {result && result.dry_run && result.totals.failed === 0 && (
            <Button variant="success" loading={run.isPending && run.variables === false} onClick={() => run.mutate(false)}>Apply</Button>
          )}
        </div>
        {result && (
          <div className="mt-4 rounded-lg border border-border p-3 text-[13px]" role="status" data-testid="import-result">
            <div className="flex items-center gap-2 font-medium">
              {result.totals.failed ? <XCircle className="h-4 w-4 text-danger" aria-hidden /> : result.applied ? <CheckCircle2 className="h-4 w-4 text-success" aria-hidden /> : <CircleDashed className="h-4 w-4 text-muted-fg" aria-hidden />}
              {result.applied ? "Imported" : result.totals.failed ? "Cannot be imported as it is" : "Check passed: nothing has changed yet"}
            </div>
            <p className="mt-1 text-muted-fg">{result.totals.inserted} to add · {result.totals.updated} to update · {result.totals.unchanged} unchanged · {result.totals.failed} failed</p>
            {changed.length > 0 && (
              <ul className="mt-2 space-y-1">
                {changed.map((t) => (
                  <li key={t.table}>{t.label}: {t.skipped ?? `${t.inserted} new, ${t.updated} updated${t.failed ? `, ${t.failed} failed` : ""}`}
                    {t.errors?.slice(0, 3).map((e, i) => <div key={i} className="text-[12px] text-danger">{e.error}</div>)}</li>
                ))}
              </ul>
            )}
            {result.warnings.map((w) => <p key={w} className="mt-1 text-[12px] text-warning">{w}</p>)}
          </div>
        )}
      </Card>
    </div>
  );
}

// ---- page ----

type Tab = "status" | "capacity" | "alerts" | "logs" | "backups" | "licence" | "history" | "transfer" | "public";
const TABS: Tab[] = ["status", "capacity", "alerts", "logs", "backups", "licence", "history", "transfer", "public"];

export function SystemPage() {
  const tid = useTenantId();
  const me = useMe();
  const roles = rolesIn(me.data);
  const admin = roles.has("tenant_admin") || roles.has("platform_admin");
  const [params, setParams] = useSearchParams();
  const asked = params.get("tab") as Tab | null;
  const [tab, setTabState] = useState<Tab>(asked && TABS.includes(asked) ? asked : "status");
  const setTab = (t: Tab) => {
    setTabState(t);
    setParams((p) => { const n = new URLSearchParams(p); if (t === "status") n.delete("tab"); else n.set("tab", t); return n; }, { replace: true });
  };
  const status = useQuery({ queryKey: ["ops", tid, "status"], queryFn: () => ops<Status>(tid, "system/status"), refetchInterval: 15_000, retry: 1 });
  const site = !!status.data?.site;
  const firing = status.data?.alerts_firing.length ?? 0;
  const tabs: Array<{ id: Tab; label: ReactNode }> = [
    { id: "status", label: "Status" },
    ...(site ? [{ id: "capacity" as Tab, label: "Capacity" }] : []),
    { id: "alerts", label: <>Alerts{firing > 0 && <span className="rounded-full bg-danger px-1.5 text-[11px] text-white">{firing}</span>}</> },
    ...(site && admin ? [{ id: "logs" as Tab, label: "Logs" }] : []),
    ...(site ? [{ id: "backups" as Tab, label: "Backups" }, { id: "licence" as Tab, label: "Licence" }] : []),
    ...(admin ? [{ id: "history" as Tab, label: "Change history" }, { id: "transfer" as Tab, label: "Export and import" }] : []),
    ...(site && admin ? [{ id: "public" as Tab, label: "Public page" }] : []),
  ];
  return (
    <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6">
      <PageHeader title="System" description="Health of the appliance, alerts, logs, backups, the licence and every settings change." />
      <ServiceGate service="ops">
        <div className="max-w-full overflow-x-auto [&_[role=tab]]:whitespace-nowrap"><Tabs value={tab} onChange={setTab} tabs={tabs} /></div>
        {tab === "status" && (status.isLoading ? <Skeleton className="h-64" /> : status.data ? <StatusTab tid={tid} st={status.data} /> : (
          <Card><EmptyState icon={<FileKey2 />} title="Status is not available yet" description={status.error ? errorText(status.error) : undefined} /></Card>
        ))}
        {tab === "capacity" && <CapacityTab tid={tid} />}
        {tab === "public" && <StatusPageTab tid={tid} />}
        {tab === "alerts" && <AlertsTab tid={tid} admin={admin} site={site} />}
        {tab === "logs" && <LogsTab tid={tid} />}
        {tab === "backups" && <BackupsTab tid={tid} />}
        {tab === "licence" && <LicenceTab tid={tid} admin={admin} />}
        {tab === "history" && <HistoryTab tid={tid} />}
        {tab === "transfer" && <TransferTab tid={tid} />}
      </ServiceGate>
    </div>
  );
}
