import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  Activity, AlertTriangle, ArrowRight, Building2, ExternalLink, KeyRound, Lock, MoreHorizontal, Pencil, Plus, RotateCcw, Sparkles, Trash2, Wand2, X,
} from "lucide-react";
import { api, ApiError, errorText } from "@/lib/api";
import { isAppliance, isPlatform, rolesIn, useMe, useTenantId, useTenantIdOptional, tenantPath } from "@/lib/session";
import type { Page, PlatformTenant } from "@/lib/types";
import { svc, ServiceGate } from "@/lib/svc";
import { relative } from "@/lib/format";
import { cn } from "@/lib/cn";
import { ConfirmDelete, Tabs, fe } from "@/components/admin";
import { AiSwitches } from "@/components/ai/AiSwitches";
import { AiUsageTab } from "@/components/ai/AiUsageTab";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { EmptyState, PageHeader, Skeleton, Table, Td, Th } from "@/components/ui/misc";

// ---- AI gateway shapes (services/ai-gateway/openapi.yaml, ADR 0016) ----
type Kind = "llm" | "stt" | "tts";
interface CatProvider { id: string; label: string; description?: string; type: string; base_url?: string; base_url_required?: boolean; capabilities: Kind[]; key_required: boolean; key_help_url?: string; dev_only?: boolean }
interface CatModel { id: string; label: string; vendor: string; released?: string; kind: Kind; price?: { input_per_mtok: number; output_per_mtok: number }; price_note?: string; ids: Record<string, string> }
interface Recommendation { tier: string; model: string; options?: Record<string, Record<string, unknown>>; why: string }
interface CatTask { id: string; kind: Kind; label: string; description: string; used_by: string[]; latency_sensitive?: boolean; recommendations: Recommendation[]; note?: string }
interface Catalog { as_of: string; note: string; sources: Array<{ title: string; url: string }>; providers: CatProvider[]; models: CatModel[]; tasks: CatTask[] }

interface Credential {
  id: string; scope: "tenant" | "platform"; name: string; provider: string; provider_label: string; capabilities: Kind[];
  base_url?: string | null; options?: Record<string, unknown>; has_key: boolean; key_hint?: string; shared: boolean; granted?: boolean;
  status: "untested" | "ok" | "failed"; status_detail?: string | null; tested_at?: string | null; models_count: number; editable: boolean; updated_at: string;
}
interface Choice { credential_id: string; model: string; options?: Record<string, unknown> }
type Tasks = Record<string, { targets: Choice[] }>;
interface EffectiveTarget { credential_id?: string; credential_name?: string; provider: string; model: string; source: string }
interface Effective { task: string; kind: Kind; source: string; targets: EffectiveTarget[] }
interface TenantSettings {
  tenant_id: string; managed_by: "tenant" | "platform"; allow_own_keys: boolean; granted_credentials: string[]; tasks: Tasks; fallback_to_platform: boolean;
  updated_at: string | null; can_edit: boolean; can_add_keys: boolean; secrets_ready: boolean; effective: Effective[];
}
interface PlatformSettings { tasks: Tasks; updated_at: string | null; secrets_ready: boolean; tenants: Array<Omit<TenantSettings, "can_edit" | "can_add_keys" | "secrets_ready" | "effective">> }

const GW = "ai-gateway";
const TIER: Record<string, { label: string; tone: "primary" | "success" | "neutral" | "warning" | "info" }> = {
  recommended: { label: "Recommended", tone: "primary" },
  budget: { label: "Budget", tone: "success" },
  alternative: { label: "Alternative", tone: "neutral" },
  premium: { label: "Premium", tone: "warning" },
  on_prem: { label: "On-premises", tone: "info" },
};
const GROUPS: Array<{ title: string; tasks: string[] }> = [
  { title: "Calls and chat", tasks: ["voice-fast", "chat-fast", "default"] },
  { title: "Agent assist, summaries and quality", tasks: ["copilot", "call-summary", "call-insights", "qa-score", "analytics"] },
  { title: "Builders", tasks: ["ivr-author"] },
  { title: "Speech", tasks: ["stt-live", "stt-batch", "tts"] },
];
const STATUS: Record<Credential["status"], { label: string; tone: "success" | "neutral" | "danger" }> = {
  ok: { label: "Connected", tone: "success" },
  untested: { label: "Not tested", tone: "neutral" },
  failed: { label: "Failed", tone: "danger" },
};
const SOURCE: Record<string, string> = {
  company: "your pick",
  "company-default": "your default pick",
  site: "site default",
  "site-default": "site default (general)",
  "built-in": "built-in",
};

const price = (m?: CatModel) =>
  !m ? "" : m.price ? `$${m.price.input_per_mtok} / $${m.price.output_per_mtok} per million tokens (in / out)` : m.price_note ?? "";

function useCatalog() {
  return useQuery({ queryKey: ["ai", "catalog"], queryFn: () => svc<Catalog>(GW, "ai/catalog"), staleTime: 10 * 60_000 });
}

/** True when the gateway answered that it runs without a database. */
const noSettings = (e: unknown) => e instanceof ApiError && e.code === "settings_unavailable";

function NoSettings() {
  return (
    <Card>
      <EmptyState
        icon={<KeyRound />}
        title="AI settings need the AI gateway's database"
        description="The AI gateway is running without DATABASE_URL, so provider keys and model choices come from its policy file only. Connect it to the ZenConnect database to manage them here."
      />
    </Card>
  );
}

// ================================================================ pages

/** Company (tenant) AI settings: /<company short name>/ai */
export function AiPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const site = isPlatform(me);
  // An appliance has one company, so its AI settings are the only ones: no site level to fall back to.
  const appliance = isAppliance(me);
  const isAdmin = rolesIn(me).has("tenant_admin");
  const [tab, setTab] = useState<"tasks" | "keys" | "switches" | "usage">(() => (new URLSearchParams(window.location.search).get("tab") === "usage" ? "usage" : "tasks"));
  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <PageHeader
        title="AI models and keys"
        description="Choose which AI provider and model handles each job, from live calls to summaries and the IVR builder. Keys are stored encrypted and never shown again after you save them."
      />
      <ServiceGate service={GW}>
        {!isAdmin ? (
          <Card><EmptyState icon={<Lock />} title="Company admins only" description="Ask a company admin to change AI settings." /></Card>
        ) : (
          <>
            <Tabs value={tab} onChange={setTab} tabs={[{ id: "tasks", label: "Models per task" }, { id: "keys", label: "Provider keys" }, { id: "switches", label: "On and off" }, { id: "usage", label: "Usage and budgets" }]} />
            {tab === "tasks" && <TenantTasks tid={tid} site={site} appliance={appliance} onKeys={() => setTab("keys")} />}
            {tab === "keys" && <KeysTab scope={{ tid }} />}
            {tab === "switches" && <AiSwitches tid={tid} />}
            {tab === "usage" && <AiUsageTab tid={tid} />}
          </>
        )}
      </ServiceGate>
    </div>
  );
}

/** Site (platform) AI settings: /platform/ai */
export function PlatformAiPage() {
  const [tab, setTab] = useState<"tasks" | "keys" | "companies" | "switches">("tasks");
  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <PageHeader
        eyebrow="Platform"
        title="AI providers"
        description="Site keys and the default model for each task. Every company uses these unless it picks its own; you can also share keys with companies or manage a company's AI for it."
      />
      <ServiceGate service={GW}>
        <Tabs value={tab} onChange={setTab} tabs={[{ id: "tasks", label: "Default models" }, { id: "keys", label: "Site keys" }, { id: "companies", label: "Companies" }, { id: "switches", label: "On and off" }]} />
        {tab === "tasks" && <PlatformTasks onKeys={() => setTab("keys")} />}
        {tab === "keys" && <KeysTab scope={{}} />}
        {tab === "companies" && <CompaniesTab />}
        {tab === "switches" && <AiSwitches />}
      </ServiceGate>
    </div>
  );
}

// ================================================================ tasks

type Scope = { tid?: string };
const credPath = (s: Scope) => (s.tid ? `tenants/${s.tid}/ai/credentials` : "ai/platform/credentials");

function useCredentials(scope: Scope, enabled = true) {
  return useQuery({ queryKey: ["ai", scope.tid ?? "platform", "credentials"], queryFn: () => svc<Page<Credential>>(GW, credPath(scope)), enabled });
}

function TenantTasks({ tid, site, appliance, onKeys }: { tid: string; site: boolean; appliance: boolean; onKeys: () => void }) {
  const qc = useQueryClient();
  const cat = useCatalog();
  const settings = useQuery({ queryKey: ["ai", tid, "settings"], queryFn: () => svc<TenantSettings>(GW, `tenants/${tid}/ai/settings`), retry: (n, e) => !noSettings(e) && n < 2 });
  const creds = useCredentials({ tid }, !settings.error);
  const save = useMutation({
    mutationFn: (body: Record<string, unknown>) => svc<TenantSettings>(GW, `tenants/${tid}/ai/settings`, { method: "PUT", body }),
    onSuccess: (s) => { qc.setQueryData(["ai", tid, "settings"], s); toast.success("AI settings saved"); },
    onError: (e) => toast.error(errorText(e)),
  });
  if (noSettings(settings.error)) return <NoSettings />;
  if (settings.error) return <Card><EmptyState icon={<AlertTriangle />} title="Couldn't load AI settings" description={errorText(settings.error)} /></Card>;
  if (cat.isLoading || settings.isLoading || !cat.data || !settings.data) return <TasksSkeleton />;
  const s = settings.data;
  const locked = !s.can_edit;
  return (
    <div className="space-y-6">
      {!s.secrets_ready && <Notice tone="warning">The AI gateway has no encryption key yet (AI_GATEWAY_SECRETS_KEYS), so provider keys cannot be saved or used. Ask whoever runs this installation to set it.</Notice>}
      {s.managed_by === "platform" && <Notice tone="info">{site ? "This company's AI is managed by the site. You can change it here as site admin; company admins can only look." : "The site admin manages AI for your company. You can see what is used, but not change it."}</Notice>}
      {!appliance && <Card className="flex flex-wrap items-center justify-between gap-4 p-5">
        <div className="max-w-2xl">
          <div className="text-[14px] font-semibold">If our picks fail, use the site's models</div>
          <p className="mt-1 text-[13px] text-muted-fg">On: when your own provider is down, calls go on to the site's default models, so the AI agent keeps answering. Off: only your own keys are ever used (data never goes to another provider), and the caller gets the fallback menu or a person instead.</p>
        </div>
        <Switch checked={s.fallback_to_platform} onCheckedChange={(v) => !locked && save.mutate({ fallback_to_platform: v })} />
      </Card>}
      <TaskList
        catalog={cat.data}
        tasks={s.tasks}
        effective={s.effective}
        creds={creds.data?.items ?? []}
        locked={locked}
        emptyHint={<>Nothing picked: {appliance ? "the built-in model" : "the site default or the built-in model"} is used. <button className="text-primary hover:underline" onClick={onKeys}>Add your own key</button> to choose.</>}
        saving={save.isPending}
        onSave={(tasks) => save.mutateAsync({ tasks })}
      />
      <Sources catalog={cat.data} />
    </div>
  );
}

function PlatformTasks({ onKeys }: { onKeys: () => void }) {
  const qc = useQueryClient();
  const cat = useCatalog();
  const settings = useQuery({ queryKey: ["ai", "platform", "settings"], queryFn: () => svc<PlatformSettings>(GW, "ai/platform/settings"), retry: (n, e) => !noSettings(e) && n < 2 });
  const creds = useCredentials({}, !settings.error);
  const save = useMutation({
    mutationFn: (tasks: Tasks) => svc<PlatformSettings>(GW, "ai/platform/settings", { method: "PUT", body: { tasks } }),
    onSuccess: (s) => { qc.setQueryData(["ai", "platform", "settings"], s); toast.success("Default models saved"); },
    onError: (e) => toast.error(errorText(e)),
  });
  if (noSettings(settings.error)) return <NoSettings />;
  if (settings.error) return <Card><EmptyState icon={<AlertTriangle />} title="Couldn't load AI settings" description={errorText(settings.error)} /></Card>;
  if (cat.isLoading || settings.isLoading || !cat.data || !settings.data) return <TasksSkeleton />;
  return (
    <div className="space-y-6">
      {!settings.data.secrets_ready && <Notice tone="warning">Set AI_GATEWAY_SECRETS_KEYS on the AI gateway (openssl rand -base64 32, written as k1:&lt;value&gt;) before adding keys.</Notice>}
      <TaskList
        catalog={cat.data}
        tasks={settings.data.tasks}
        creds={creds.data?.items ?? []}
        locked={false}
        emptyHint={<>No site default: the AI gateway's built-in policy file decides. <button className="text-primary hover:underline" onClick={onKeys}>Add a site key</button> to choose.</>}
        saving={save.isPending}
        onSave={(tasks) => save.mutateAsync(tasks)}
      />
      <Sources catalog={cat.data} />
    </div>
  );
}

function TasksSkeleton() {
  return <div className="space-y-3">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-28" />)}</div>;
}

function Notice({ tone, children }: { tone: "warning" | "info"; children: ReactNode }) {
  return (
    <div className={cn("flex items-start gap-2.5 rounded-xl border px-4 py-3 text-[13px]", tone === "warning" ? "border-warning/30 bg-warning/10 text-fg" : "border-info/30 bg-info/10 text-fg")}>
      <AlertTriangle className={cn("mt-0.5 h-4 w-4 shrink-0", tone === "warning" ? "text-warning" : "text-info")} />
      <div>{children}</div>
    </div>
  );
}

function TaskList({ catalog, tasks, effective, creds, locked, emptyHint, saving, onSave }: {
  catalog: Catalog; tasks: Tasks; effective?: Effective[]; creds: Credential[]; locked: boolean; emptyHint: ReactNode; saving: boolean;
  onSave: (tasks: Tasks) => Promise<unknown>;
}) {
  const [editing, setEditing] = useState<CatTask | null>(null);
  const models = useMemo(() => new Map(catalog.models.map((m) => [m.id, m])), [catalog]);
  const byTask = useMemo(() => new Map(catalog.tasks.map((t) => [t.id, t])), [catalog]);
  const credById = useMemo(() => new Map(creds.map((c) => [c.id, c])), [creds]);
  const put = (task: string, targets: Choice[]) => {
    const next: Tasks = { ...tasks };
    if (targets.length) next[task] = { targets };
    else delete next[task];
    return onSave(next);
  };
  return (
    <>
      {GROUPS.map((g) => {
        const list = g.tasks.map((id) => byTask.get(id)).filter((t): t is CatTask => !!t);
        if (!list.length) return null;
        return (
          <section key={g.title}>
            <h2 className="mb-2.5 text-[12px] font-semibold uppercase tracking-wide text-muted-fg">{g.title}</h2>
            <div className="space-y-3">
              {list.map((t) => {
                const rec = models.get(t.recommendations[0]!.model);
                const picks = tasks[t.id]?.targets ?? [];
                const eff = effective?.find((e) => e.task === t.id);
                return (
                  <Card key={t.id} className="p-5">
                    <div className="flex flex-wrap items-start gap-4">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-[15px] font-semibold">{t.label}</h3>
                          {t.latency_sensitive && <Badge tone="info">Real time</Badge>}
                          <span className="font-mono text-[11.5px] text-muted-fg">{t.id}</span>
                        </div>
                        <p className="mt-1 text-[13px] text-muted-fg">{t.description}</p>
                        <div className="mt-3 flex flex-wrap items-center gap-2 text-[12.5px]">
                          <Badge tone="primary"><Sparkles className="h-3 w-3" />Recommended</Badge>
                          <span className="font-medium">{rec?.label}</span>
                          <span className="text-muted-fg">{rec?.vendor} · {price(rec)}</span>
                        </div>
                        <p className="mt-1 text-[12.5px] text-muted-fg">{t.recommendations[0]!.why}</p>
                      </div>
                      {!locked && <Button variant="secondary" size="sm" onClick={() => setEditing(t)}><Pencil className="h-4 w-4" />{picks.length ? "Change" : "Choose"}</Button>}
                    </div>
                    <div className="mt-4 rounded-lg bg-subtle px-3.5 py-2.5 text-[12.5px]">
                      {picks.length > 0 ? (
                        <ChainLine label="Your choice" items={picks.map((p) => ({ name: credById.get(p.credential_id)?.name ?? "Removed key", model: p.model }))} />
                      ) : (
                        <span className="text-muted-fg">{emptyHint}</span>
                      )}
                      {eff && (
                        <div className="mt-1.5 text-muted-fg">
                          {eff.targets.length === 0
                            ? t.kind === "llm" ? "Now: no model is reachable for this task." : "Now: the speech service's own settings are used."
                            : <ChainLine label="Now used" muted items={eff.targets.map((x) => ({ name: x.credential_name ?? x.provider, model: x.model, note: SOURCE[x.source] ?? x.source }))} />}
                        </div>
                      )}
                    </div>
                  </Card>
                );
              })}
            </div>
          </section>
        );
      })}
      {editing && (
        <TaskDialog
          task={editing}
          catalog={catalog}
          creds={creds}
          initial={tasks[editing.id]?.targets ?? []}
          saving={saving}
          onClose={() => setEditing(null)}
          onSave={async (targets) => { await put(editing.id, targets); setEditing(null); }}
        />
      )}
    </>
  );
}

function ChainLine({ label, items, muted }: { label: string; items: Array<{ name: string; model: string; note?: string }>; muted?: boolean }) {
  return (
    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
      <span className={cn("font-medium", muted ? "text-muted-fg" : "text-fg")}>{label}:</span>
      {items.map((it, i) => (
        <span key={i} className="inline-flex items-center gap-1.5">
          {i > 0 && <ArrowRight className="h-3 w-3 text-muted-fg" />}
          <span>{it.name}</span>
          <span className="font-mono text-[11.5px] text-muted-fg">{it.model}</span>
          {it.note && <span className="text-[11px] text-muted-fg">({it.note})</span>}
        </span>
      ))}
    </div>
  );
}

function suggestionsFor(catalog: Catalog, task: CatTask, provider: string) {
  const out: Array<{ id: string; label: string; tier: string; options?: Record<string, unknown> }> = [];
  for (const r of task.recommendations) {
    const m = catalog.models.find((x) => x.id === r.model);
    const id = m?.ids[provider];
    if (m && id) out.push({ id, label: m.label, tier: r.tier, options: r.options?.[provider] });
  }
  return out;
}

function TaskDialog({ task, catalog, creds, initial, saving, onClose, onSave }: {
  task: CatTask; catalog: Catalog; creds: Credential[]; initial: Choice[]; saving: boolean; onClose: () => void; onSave: (t: Choice[]) => Promise<void>;
}) {
  const usable = creds.filter((c) => c.capabilities.includes(task.kind) && (c.has_key || !catalog.providers.find((p) => p.id === c.provider)?.key_required));
  const [rows, setRows] = useState<Choice[]>(() => (initial.length ? initial.map((c) => ({ ...c })) : []));
  const [err, setErr] = useState<unknown>(null);
  const set = (i: number, c: Partial<Choice>) => setRows((r) => r.map((x, j) => (j === i ? { ...x, ...c } : x)));
  const pickKey = (i: number, id: string) => {
    const cred = usable.find((c) => c.id === id);
    const s = cred ? suggestionsFor(catalog, task, cred.provider)[0] : undefined;
    set(i, { credential_id: id, model: s?.id ?? "", options: s?.options });
  };
  const add = () => {
    const first = usable[0];
    const s = first ? suggestionsFor(catalog, task, first.provider)[0] : undefined;
    setRows((r) => [...r, { credential_id: first?.id ?? "", model: s?.id ?? "", options: s?.options }]);
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      await onSave(rows.filter((r) => r.credential_id && r.model.trim()));
    } catch (x) {
      setErr(x);
    }
  };
  return (
    <Dialog
      open
      wide
      onOpenChange={(v) => !v && onClose()}
      title={task.label}
      description={task.description}
      footer={
        <>
          {initial.length > 0 && <Button variant="ghost" className="mr-auto" onClick={() => onSave([]).catch(setErr)}><RotateCcw className="h-4 w-4" />Use the default</Button>}
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button type="submit" form="ai-task-form" loading={saving}>Save</Button>
        </>
      }
    >
      <form id="ai-task-form" onSubmit={submit} className="space-y-4">
        <div className="space-y-2 rounded-xl border border-border p-3.5">
          <div className="text-[12px] font-semibold uppercase tracking-wide text-muted-fg">Suggested models (researched {catalog.as_of})</div>
          {task.recommendations.map((r) => {
            const m = catalog.models.find((x) => x.id === r.model);
            return (
              <div key={r.model} className="text-[12.5px]">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={TIER[r.tier]?.tone ?? "neutral"}>{TIER[r.tier]?.label ?? r.tier}</Badge>
                  <span className="font-medium">{m?.label}</span>
                  <span className="text-muted-fg">{m?.vendor}{m?.price ? ` · $${m.price.input_per_mtok} / $${m.price.output_per_mtok}` : ""}</span>
                  <span className="text-[11.5px] text-muted-fg">via {Object.keys(m?.ids ?? {}).map((p) => catalog.providers.find((x) => x.id === p)?.label ?? p).join(", ")}</span>
                </div>
                <p className="mt-0.5 text-muted-fg">{r.why}</p>
              </div>
            );
          })}
          {task.note && <p className="pt-1 text-[12px] text-muted-fg">{task.note}</p>}
        </div>

        {usable.length === 0 ? (
          <Notice tone="info">No key can do this yet. Add a key for a provider that offers {task.kind === "llm" ? "AI models" : task.kind === "stt" ? "speech-to-text" : "text-to-speech"} first (for example {task.kind === "llm" ? "OpenRouter, which reaches every model above with one key" : "Deepgram or ElevenLabs"}).</Notice>
        ) : (
          <div className="space-y-3">
            {rows.map((r, i) => {
              const cred = usable.find((c) => c.id === r.credential_id);
              const sugg = cred ? suggestionsFor(catalog, task, cred.provider) : [];
              return (
                <div key={i} className="rounded-xl border border-border p-3.5">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="text-[12.5px] font-semibold">{i === 0 ? "Main" : `Fallback ${i}`}</span>
                    <Button variant="ghost" size="iconSm" aria-label="Remove" onClick={() => setRows((x) => x.filter((_, j) => j !== i))}><X className="h-4 w-4" /></Button>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="Key" error={fe(err, `tasks.${task.id}.targets[${i}].credential_id`)}>
                      <Select value={r.credential_id} onValueChange={(v) => pickKey(i, v)} options={usable.map((c) => ({ value: c.id, label: `${c.name} · ${c.provider_label}${c.scope === "platform" ? " (site)" : ""}` }))} placeholder="Choose a key" />
                    </Field>
                    <ModelField
                      credId={r.credential_id}
                      scope={cred?.scope === "platform" ? {} : undefined}
                      value={r.model}
                      onChange={(model) => {
                        const s = sugg.find((x) => x.id === model);
                        set(i, { model, options: s ? s.options : r.options });
                      }}
                      suggestions={sugg}
                      error={fe(err, `tasks.${task.id}.targets[${i}].model`)}
                    />
                  </div>
                  {r.options && Object.keys(r.options).length > 0 && (
                    <p className="mt-2 text-[12px] text-muted-fg">Settings: <span className="font-mono">{Object.entries(r.options).map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : String(v)}`).join(", ")}</span></p>
                  )}
                </div>
              );
            })}
            {rows.length < 3 && <Button variant="secondary" size="sm" onClick={add}><Plus className="h-4 w-4" />{rows.length ? "Add a fallback" : "Choose a model"}</Button>}
            {err != null && !(err instanceof ApiError && err.errors.length) && <p className="text-[12.5px] text-danger">{errorText(err)}</p>}
          </div>
        )}
      </form>
    </Dialog>
  );
}

function ModelField({ credId, value, onChange, suggestions, error }: {
  credId: string; scope?: Scope; value: string; onChange: (v: string) => void; suggestions: Array<{ id: string; label: string; tier: string }>; error?: string;
}) {
  const tid = useTenantIdOptional();
  const listed = useQuery({
    queryKey: ["ai", "models", credId],
    queryFn: () => svc<Page<string>>(GW, `${tid ? `tenants/${tid}/ai/credentials` : "ai/platform/credentials"}/${credId}/models`),
    enabled: !!credId,
    staleTime: 60_000,
    retry: false,
  });
  const listId = `models-${credId}`;
  const all = listed.data?.items ?? [];
  return (
    <Field label="Model" error={error} hint={all.length ? `${all.length} models from the last connection test; type to search.` : "Test the key to list every model it offers."}>
      <Input list={listId} value={value} onChange={(e) => onChange(e.target.value)} placeholder="model id" className="font-mono text-[12.5px]" />
      <datalist id={listId}>
        {suggestions.map((s) => <option key={`s-${s.id}`} value={s.id}>{`${TIER[s.tier]?.label ?? s.tier}: ${s.label}`}</option>)}
        {all.filter((m) => !suggestions.some((s) => s.id === m)).slice(0, 500).map((m) => <option key={m} value={m} />)}
      </datalist>
      {suggestions.length > 0 && (
        <div className="flex flex-wrap gap-1.5 pt-1">
          {suggestions.slice(0, 3).map((s) => (
            <button type="button" key={s.id} onClick={() => onChange(s.id)} className={cn("inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11.5px] ring-1 ring-inset", value === s.id ? "bg-primary/10 text-primary ring-primary/30" : "text-muted-fg ring-border hover:text-fg")}>
              <Wand2 className="h-3 w-3" />{s.label}
            </button>
          ))}
        </div>
      )}
    </Field>
  );
}


function Sources({ catalog }: { catalog: Catalog }) {
  return (
    <details className="rounded-xl border border-border bg-card px-5 py-3 text-[12.5px] text-muted-fg">
      <summary className="cursor-pointer font-medium text-fg">How these recommendations were chosen</summary>
      <p className="mt-2">{catalog.note}</p>
      <ul className="mt-2 list-disc space-y-0.5 pl-5">
        {catalog.sources.map((s) => <li key={s.url}><a className="text-primary hover:underline" href={s.url} target="_blank" rel="noreferrer noopener">{s.title}</a></li>)}
      </ul>
    </details>
  );
}

// ================================================================ keys

function KeysTab({ scope }: { scope: Scope }) {
  const qc = useQueryClient();
  const cat = useCatalog();
  const list = useCredentials(scope);
  const settings = useQuery({
    queryKey: ["ai", scope.tid, "settings"],
    queryFn: () => svc<TenantSettings>(GW, `tenants/${scope.tid}/ai/settings`),
    enabled: !!scope.tid,
    retry: false,
  });
  const [editing, setEditing] = useState<{ cred?: Credential } | null>(null);
  const [deleting, setDeleting] = useState<Credential | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["ai"] });
  const test = useMutation({
    mutationFn: (c: Credential) => svc<{ ok: boolean; detail: string; models_count: number; latency_ms: number }>(GW, `${credPath(scope)}/${c.id}/test`, { method: "POST", body: {} }),
    onSuccess: (r, c) => {
      if (r.ok) toast.success(`${c.name}: ${r.detail}${r.models_count ? ` ${r.models_count} models available.` : ""}`);
      else toast.error(`${c.name}: ${r.detail}`);
      refresh();
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const remove = useMutation({
    mutationFn: (c: Credential) => svc(GW, `${credPath(scope)}/${c.id}`, { method: "DELETE" }),
    onSuccess: () => { toast.success("Key removed"); setDeleting(null); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });
  if (noSettings(list.error)) return <NoSettings />;
  const canAdd = scope.tid ? !!settings.data?.can_add_keys : true;
  const items = list.data?.items ?? [];
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-3xl text-[13px] text-muted-fg">
          {scope.tid
            ? "Your company's own keys, and site keys the site admin shares with you. One OpenRouter key reaches models from every major vendor."
            : "Site keys. A shared key can be picked by every company; others only by companies you grant it to (Companies tab). The defaults you choose apply to every company either way."}
        </p>
        {canAdd && <Button onClick={() => setEditing({})}><Plus className="h-4 w-4" />Add a key</Button>}
      </div>
      {scope.tid && settings.data && !settings.data.can_add_keys && (
        <div className="mb-4"><Notice tone="info">{settings.data.managed_by === "platform" ? "The site admin manages AI for your company." : "The site admin has not allowed your company to add its own keys."}</Notice></div>
      )}
      {list.isLoading || cat.isLoading ? (
        <div className="space-y-2">{[0, 1].map((i) => <Skeleton key={i} className="h-16" />)}</div>
      ) : items.length === 0 ? (
        <Card>
          <EmptyState
            icon={<KeyRound />}
            title="No keys yet"
            description="Add an API key from OpenRouter, OpenAI, Anthropic, Google, Azure, Mistral, Groq, DeepSeek, xAI, your own server, Deepgram or ElevenLabs."
            action={canAdd ? <Button onClick={() => setEditing({})}><Plus className="h-4 w-4" />Add a key</Button> : undefined}
          />
        </Card>
      ) : (
        <Card>
          <Table>
            <thead>
              <tr><Th>Name</Th><Th>Provider</Th><Th>Key</Th><Th>Status</Th><Th className="w-0" /></tr>
            </thead>
            <tbody>
              {items.map((c) => {
                const st = STATUS[c.status];
                return (
                  <tr key={c.id}>
                    <Td>
                      <div className="font-medium">{c.name}</div>
                      <div className="mt-0.5 flex gap-1.5">
                        {c.scope === "platform" && <Badge tone="info">{scope.tid ? (c.shared ? "Site key, shared" : "Site key, granted to you") : c.shared ? "Shared with all companies" : "Granted companies only"}</Badge>}
                        {c.options?.locality === "local" && <Badge>On-premises</Badge>}
                      </div>
                    </Td>
                    <Td>
                      <div>{c.provider_label}</div>
                      {c.base_url && <div className="font-mono text-[11.5px] text-muted-fg">{c.base_url}</div>}
                    </Td>
                    <Td className="font-mono text-[12.5px] text-muted-fg">{c.has_key ? (c.key_hint ? `••••${c.key_hint}` : "saved") : c.scope === "platform" && scope.tid ? "held by the site" : "none"}</Td>
                    <Td>
                      <Badge tone={st.tone}>{st.label}</Badge>
                      <div className="mt-0.5 max-w-xs truncate text-[11.5px] text-muted-fg" title={c.status_detail ?? undefined}>
                        {c.tested_at ? `${relative(c.tested_at)}${c.status === "ok" && c.models_count ? ` · ${c.models_count} models` : ""}` : ""}
                        {c.status === "failed" && c.status_detail ? ` · ${c.status_detail}` : ""}
                      </div>
                    </Td>
                    <Td>
                      <div className="flex items-center justify-end gap-1">
                        {c.editable && <Button variant="secondary" size="sm" loading={test.isPending && test.variables?.id === c.id} onClick={() => test.mutate(c)}><Activity className="h-4 w-4" />Test</Button>}
                        {c.editable && (
                          <Menu>
                            <MenuTrigger asChild><Button variant="ghost" size="iconSm" aria-label={`Actions for ${c.name}`}><MoreHorizontal className="h-4 w-4" /></Button></MenuTrigger>
                            <MenuContent>
                              <MenuItem icon={<Pencil />} onSelect={() => setEditing({ cred: c })}>Edit or replace key</MenuItem>
                              <MenuSeparator />
                              <MenuItem icon={<Trash2 />} danger onSelect={() => setDeleting(c)}>Remove</MenuItem>
                            </MenuContent>
                          </Menu>
                        )}
                      </div>
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        </Card>
      )}
      {editing && cat.data && <KeyDialog scope={scope} catalog={cat.data} cred={editing.cred} onClose={() => setEditing(null)} onSaved={(c, isNew) => { setEditing(null); refresh(); if (isNew) test.mutate(c); }} />}
      <ConfirmDelete
        open={!!deleting}
        title={`Remove ${deleting?.name ?? ""}?`}
        description="The encrypted key is deleted. Tasks that use it must be changed first."
        action="Remove"
        busy={remove.isPending}
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting)}
      />
    </>
  );
}

function KeyDialog({ scope, catalog, cred, onClose, onSaved }: { scope: Scope; catalog: Catalog; cred?: Credential; onClose: () => void; onSaved: (c: Credential, isNew: boolean) => void }) {
  const [provider, setProvider] = useState(cred?.provider ?? "openrouter");
  const p = catalog.providers.find((x) => x.id === provider);
  const [name, setName] = useState(cred?.name ?? p?.label ?? "");
  const [key, setKey] = useState("");
  const [baseURL, setBaseURL] = useState(cred?.base_url ?? "");
  const [local, setLocal] = useState(cred?.options?.locality === "local");
  const [shared, setShared] = useState(cred?.shared ?? false);
  const save = useMutation({
    mutationFn: () => {
      const body: Record<string, unknown> = { name };
      if (!cred) body.provider = provider;
      if (key.trim() || !cred) body.api_key = key;
      if (p?.base_url_required) body.base_url = baseURL;
      if (provider === "openai-compatible") body.options = local ? { locality: "local" } : {};
      if (!scope.tid) body.shared = shared;
      return cred
        ? svc<Credential>(GW, `${credPath(scope)}/${cred.id}`, { method: "PATCH", body })
        : svc<Credential>(GW, credPath(scope), { method: "POST", body });
    },
    onSuccess: (c) => { toast.success(cred ? "Key updated" : "Key saved. Testing it now..."); onSaved(c, !cred); },
  });
  const err = save.error;
  const caps = (x: CatProvider) => x.capabilities.map((c) => (c === "llm" ? "AI models" : c === "stt" ? "speech-to-text" : "voice")).join(", ");
  return (
    <Dialog
      open
      onOpenChange={(v) => !v && onClose()}
      title={cred ? `Edit ${cred.name}` : "Add a provider key"}
      description="The key is encrypted before it is stored and is never shown again. Paste a new one to replace it."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button type="submit" form="ai-key-form" loading={save.isPending}>{cred ? "Save" : "Save and test"}</Button></>}
    >
      <form id="ai-key-form" className="space-y-4" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <Field label="Provider" hint={p ? <>{p.description ? `${p.description} ` : ""}Used for {caps(p)}.{p.key_help_url && <> <a href={p.key_help_url} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-0.5 text-primary hover:underline">Get a key<ExternalLink className="h-3 w-3" /></a></>}</> : undefined}>
          {cred ? (
            <Input value={cred.provider_label} disabled />
          ) : (
            <Select
              value={provider}
              onValueChange={(v) => {
                const np = catalog.providers.find((x) => x.id === v);
                if (!name || name === p?.label) setName(np?.label ?? "");
                setProvider(v);
              }}
              options={catalog.providers.map((x) => ({ value: x.id, label: x.label }))}
            />
          )}
        </Field>
        <Field label="Name" error={fe(err, "name")}>
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />
        </Field>
        {(p?.key_required || provider === "openai-compatible") && (
          <Field label={cred ? "Replace the API key" : "API key"} error={fe(err, "api_key")} hint={cred?.has_key ? `Saved key ends in ${cred.key_hint || "(hidden)"}. Leave empty to keep it.` : p?.key_required ? undefined : "Optional for servers without a key."}>
            <Input type="password" autoComplete="off" spellCheck={false} value={key} onChange={(e) => setKey(e.target.value)} placeholder={cred ? "••••••••" : "Paste the key"} className="font-mono" />
          </Field>
        )}
        {p?.base_url_required && (
          <Field label="Base URL" error={fe(err, "base_url")} hint={provider === "azure-openai" ? "https://<resource>.openai.azure.com/openai/v1" : "The server's OpenAI-style API root, such as https://llm.example.com/v1"}>
            <Input value={baseURL} onChange={(e) => setBaseURL(e.target.value)} placeholder="https://" className="font-mono" />
          </Field>
        )}
        {provider === "openai-compatible" && (
          <label className="flex items-center justify-between gap-3 text-[13px]">
            <span><span className="font-medium">Runs on our own network</span><span className="block text-[12.5px] text-muted-fg">Counts as on-premises, so companies that keep data in the building can use it.</span></span>
            <Switch checked={local} onCheckedChange={setLocal} />
          </label>
        )}
        {!scope.tid && (
          <label className="flex items-center justify-between gap-3 text-[13px]">
            <span><span className="font-medium">Let every company pick this key</span><span className="block text-[12.5px] text-muted-fg">Usage is billed to the site's account with the provider.</span></span>
            <Switch checked={shared} onCheckedChange={setShared} />
          </label>
        )}
        {err != null && !(err instanceof ApiError && err.errors.length) && <p className="text-[12.5px] text-danger">{errorText(err)}</p>}
      </form>
    </Dialog>
  );
}

// ================================================================ companies (site admin)

function CompaniesTab() {
  const qc = useQueryClient();
  const tenants = useQuery({ queryKey: ["platform-tenants"], queryFn: () => api<Page<PlatformTenant>>("/platform/tenants") });
  const settings = useQuery({ queryKey: ["ai", "platform", "settings"], queryFn: () => svc<PlatformSettings>(GW, "ai/platform/settings"), retry: (n, e) => !noSettings(e) && n < 2 });
  const creds = useCredentials({}, !settings.error);
  const [granting, setGranting] = useState<PlatformTenant | null>(null);
  const save = useMutation({
    mutationFn: ({ tid, body }: { tid: string; body: Record<string, unknown> }) => svc<TenantSettings>(GW, `tenants/${tid}/ai/settings`, { method: "PUT", body }),
    onSuccess: () => { toast.success("Saved"); qc.invalidateQueries({ queryKey: ["ai"] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  if (noSettings(settings.error)) return <NoSettings />;
  if (tenants.isLoading || settings.isLoading) return <TasksSkeleton />;
  const byTenant = new Map((settings.data?.tenants ?? []).map((t) => [t.tenant_id, t]));
  const items = tenants.data?.items ?? [];
  if (!items.length) return <Card><EmptyState icon={<Building2 />} title="No companies yet" /></Card>;
  return (
    <>
      <Card>
        <Table>
          <thead><tr><Th>Company</Th><Th>Who manages AI</Th><Th>Own keys</Th><Th>Site keys granted</Th><Th>Own picks</Th><Th className="w-0" /></tr></thead>
          <tbody>
            {items.map((t) => {
              const s = byTenant.get(t.id);
              const managed = s?.managed_by ?? "tenant";
              const allow = s?.allow_own_keys ?? true;
              const granted = s?.granted_credentials ?? [];
              return (
                <tr key={t.id}>
                  <Td><div className="font-medium">{t.name}</div><div className="font-mono text-[11.5px] text-muted-fg">{t.sip_domain ?? t.slug}</div></Td>
                  <Td className="w-48">
                    <Select value={managed} onValueChange={(v) => save.mutate({ tid: t.id, body: { managed_by: v } })} options={[{ value: "tenant", label: "The company" }, { value: "platform", label: "The site (locked)" }]} />
                  </Td>
                  <Td><Switch checked={allow} onCheckedChange={(v) => save.mutate({ tid: t.id, body: { allow_own_keys: v } })} /></Td>
                  <Td>
                    <button className="text-[13px] text-primary hover:underline" onClick={() => setGranting(t)}>{granted.length ? `${granted.length} key${granted.length > 1 ? "s" : ""}` : "None"}</button>
                  </Td>
                  <Td className="text-[13px] text-muted-fg">{Object.keys(s?.tasks ?? {}).length || "Site defaults"}</Td>
                  <Td><Link to={tenantPath(t, `ai`)} className="inline-flex items-center gap-1 text-[13px] text-primary hover:underline">Open<ArrowRight className="h-3.5 w-3.5" /></Link></Td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      </Card>
      {granting && (
        <GrantDialog
          tenant={granting}
          creds={(creds.data?.items ?? []).filter((c) => !c.shared)}
          granted={byTenant.get(granting.id)?.granted_credentials ?? []}
          busy={save.isPending}
          onClose={() => setGranting(null)}
          onSave={(ids) => save.mutate({ tid: granting.id, body: { granted_credentials: ids } }, { onSuccess: () => setGranting(null) })}
        />
      )}
    </>
  );
}

function GrantDialog({ tenant, creds, granted, busy, onClose, onSave }: { tenant: PlatformTenant; creds: Credential[]; granted: string[]; busy: boolean; onClose: () => void; onSave: (ids: string[]) => void }) {
  const [sel, setSel] = useState(new Set(granted));
  return (
    <Dialog
      open
      onOpenChange={(v) => !v && onClose()}
      title={`Site keys for ${tenant.name}`}
      description="Granted keys can be picked by this company's admins for any task. Shared keys are available to every company already."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={busy} onClick={() => onSave([...sel])}>Save</Button></>}
    >
      {creds.length === 0 ? (
        <p className="text-[13px] text-muted-fg">No unshared site keys yet. Add one on the Site keys tab.</p>
      ) : (
        <div className="space-y-2">
          {creds.map((c) => (
            <label key={c.id} className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2 text-[13px]">
              <span><span className="font-medium">{c.name}</span> <span className="text-muted-fg">· {c.provider_label}</span></span>
              <Switch checked={sel.has(c.id)} onCheckedChange={(v) => setSel((s) => { const n = new Set(s); if (v) n.add(c.id); else n.delete(c.id); return n; })} />
            </label>
          ))}
        </div>
      )}
    </Dialog>
  );
}
