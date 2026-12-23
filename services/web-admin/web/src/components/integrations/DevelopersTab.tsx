import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { BookOpen, KeyRound, MoreHorizontal, Plus, RotateCw, Send, Trash2, Webhook } from "lucide-react";
import { api, ApiError, errorText } from "@/lib/api";
import { svc } from "@/lib/svc";
import { relative } from "@/lib/format";
import { ConfirmDelete } from "@/components/admin";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { CopyField, EmptyState, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { AiToolsSection } from "./AiToolsSection";


/** Status pill. Success and danger use a coloured dot on a neutral pill: the tinted badges miss 4.5:1 in dark mode at this size. */
function Pill({ tone, children }: { tone: "success" | "danger" | "neutral" | "warning" | "info" | "primary"; children: ReactNode }) {
  if (tone !== "success" && tone !== "danger") return <Badge tone={tone}>{children}</Badge>;
  return <Badge><span aria-hidden className={tone === "success" ? "h-1.5 w-1.5 rounded-full bg-success" : "h-1.5 w-1.5 rounded-full bg-danger"} />{children}</Badge>;
}

/**
 * Developers tab of Integrations (build plan P3-13, ADR 0028): API keys for the public REST API
 * (web-admin /tenants/:tid/api-keys), signed outbound webhooks with delivery statistics
 * (services/integrations), and a link to the developer portal (/api/public/docs) generated from the
 * same OpenAPI file the tests check. Keys: company administrators and developers; webhooks: administrators.
 */

export interface ApiKey {
  id: string; name: string; key_hint: string; scopes: string[]; rate_per_minute: number; expires_at: string | null; revoked_at: string | null;
  last_used_at: string | null; created_at: string; status: "active" | "revoked" | "expired"; key?: string;
}
interface Scope { scope: string; description: string }
interface Stats { delivered: number; failed: number; pending: number; avg_latency_ms: number; p95_latency_ms: number; last_delivered_at: string | null; last_response_status: number | null }
export interface WebhookSub { id: string; name: string; url: string; events: string[]; enabled: boolean; secret_hint: string; created_at: string; stats_24h: Stats; secret?: string }
interface EventType { type: string; description: string }
interface Delivery { id: number; event_id: string; event_type: string; status: "pending" | "sending" | "delivered" | "failed"; attempts: number; next_attempt_at: string; response_status: number | null; latency_ms: number | null; last_error?: string; created_at: string; delivered_at: string | null }

const KEY_STATUS: Record<ApiKey["status"], { label: string; tone: "success" | "neutral" | "danger" }> = {
  active: { label: "Active", tone: "success" }, revoked: { label: "Revoked", tone: "danger" }, expired: { label: "Expired", tone: "neutral" },
};
const DELIVERY: Record<Delivery["status"], { label: string; tone: "success" | "neutral" | "danger" | "info" }> = {
  delivered: { label: "Delivered", tone: "success" }, pending: { label: "Retrying", tone: "neutral" }, sending: { label: "Sending", tone: "info" }, failed: { label: "Failed", tone: "danger" },
};

export function DevelopersTab({ tid, isAdmin, isCompanyAdmin }: { tid: string; isAdmin: boolean; isCompanyAdmin: boolean }) {
  return (
    <div className="space-y-6" data-testid="integrations-developers">
      <Card className="flex flex-wrap items-center gap-3 p-4">
        <BookOpen className="h-5 w-5 text-primary" aria-hidden />
        <p className="min-w-[12rem] flex-1 text-[13px]">
          Your own systems can read people, queues and calls and ask for callbacks through the public API, and get signed webhooks when things happen. The developer guide lists every call, scope and event.
        </p>
        <a href="/api/public/docs" target="_blank" rel="noopener"
          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 text-[13px] font-medium shadow-sm transition-colors hover:bg-muted">
          Open the developer guide
        </a>
      </Card>
      <ApiKeys tid={tid} />
      {isAdmin && <Webhooks tid={tid} />}
      {isCompanyAdmin && <AiToolsSection tid={tid} />}
    </div>
  );
}

// ---- API keys -------------------------------------------------------------------------------------

function ApiKeys({ tid }: { tid: string }) {
  const qc = useQueryClient();
  const keys = useQuery({ queryKey: ["api-keys", tid], queryFn: () => api<{ items: ApiKey[] }>(`/tenants/${tid}/api-keys`) });
  const [creating, setCreating] = useState(false);
  const [shown, setShown] = useState<ApiKey | null>(null);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  const revoke = useMutation({
    mutationFn: (k: ApiKey) => api<ApiKey>(`/tenants/${tid}/api-keys/${k.id}/revoke`, { method: "POST", body: {} }),
    onSuccess: (k) => { qc.invalidateQueries({ queryKey: ["api-keys", tid] }); setRevoking(null); toast.success(`${k.name} revoked: it stops working within a minute`); },
    onError: (e) => toast.error(errorText(e)),
  });
  const items = keys.data?.items ?? [];
  return (
    <section aria-labelledby="api-keys-h" className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="max-w-3xl">
          <h2 id="api-keys-h" className="text-[15px] font-semibold">API keys</h2>
          <p className="text-[13px] text-muted-fg">Each key reaches only this company, can do only what its scopes allow, and has its own limit per minute. A revoked key stops working within a minute.</p>
        </div>
        <Button onClick={() => setCreating(true)}><Plus className="h-4 w-4" />New key</Button>
      </div>
      <Card>
        {keys.isLoading ? <div className="p-5"><Skeleton className="h-20" /></div> : keys.isError ? (
          <EmptyState title="API keys are not available" description={errorText(keys.error)} />
        ) : items.length === 0 ? (
          <EmptyState icon={<KeyRound />} title="No API keys yet" description="Create one for each system that calls ZenConnect, so you can revoke them one by one." />
        ) : (
          <Table aria-label="API keys">
            <thead><tr><Th>Name</Th><Th>Key</Th><Th>Scopes</Th><Th>Limit</Th><Th>Last used</Th><Th>Status</Th><Th className="relative"><span className="sr-only">Actions</span></Th></tr></thead>
            <tbody>
              {items.map((k) => (
                <tr key={k.id} data-status={k.status}>
                  <Td className="font-medium">{k.name}</Td>
                  <Td className="whitespace-nowrap font-mono text-[12.5px]">{k.key_hint}</Td>
                  <Td><div className="flex flex-wrap gap-1">{k.scopes.map((s) => <Badge key={s}>{s}</Badge>)}</div></Td>
                  <Td className="whitespace-nowrap tabular">{k.rate_per_minute}/min</Td>
                  <Td className="whitespace-nowrap text-[12.5px]">{k.last_used_at ? relative(k.last_used_at) : "Never"}</Td>
                  <Td><Pill tone={KEY_STATUS[k.status].tone}>{KEY_STATUS[k.status].label}</Pill>{k.expires_at && k.status === "active" && <div className="text-[12px] text-muted-fg">Ends {relative(k.expires_at)}</div>}</Td>
                  <Td className="text-right">
                    {k.status === "active" && <Button size="sm" variant="ghost" onClick={() => setRevoking(k)} aria-label={`Revoke ${k.name}`}>Revoke</Button>}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      {creating && <NewKey tid={tid} onClose={() => setCreating(false)} onCreated={(k) => { setCreating(false); setShown(k); qc.invalidateQueries({ queryKey: ["api-keys", tid] }); }} />}
      <Dialog open={!!shown} onOpenChange={(v) => !v && setShown(null)} title="Copy the key now" description="This is the only time it is shown. Store it in the system that will call ZenConnect."
        footer={<Button onClick={() => setShown(null)}>I stored it</Button>}>
        {shown?.key && <CopyField label={`API key for ${shown.name}`} value={shown.key} />}
        <p className="mt-3 text-[12.5px] text-muted-fg">Send it as <code className="font-mono">Authorization: Bearer &lt;key&gt;</code>. Try it with <code className="font-mono">GET /api/public/v1/me</code>.</p>
      </Dialog>
      <ConfirmDelete open={!!revoking} title={`Revoke ${revoking?.name ?? ""}?`} action="Revoke"
        description="Calls with this key are refused within a minute. This cannot be undone; create a new key if the system still needs access."
        busy={revoke.isPending} onCancel={() => setRevoking(null)} onConfirm={() => revoking && revoke.mutate(revoking)} />
    </section>
  );
}

function NewKey({ tid, onClose, onCreated }: { tid: string; onClose: () => void; onCreated: (k: ApiKey) => void }) {
  const scopes = useQuery({ queryKey: ["api-scopes"], queryFn: () => api<{ items: Scope[] }>("/api-scopes"), staleTime: 10 * 60_000 });
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [rate, setRate] = useState("120");
  const [expiry, setExpiry] = useState("never");
  const [err, setErr] = useState<ApiError | null>(null);
  const create = useMutation({
    mutationFn: () => api<ApiKey>(`/tenants/${tid}/api-keys`, {
      method: "POST",
      body: { name: name.trim(), scopes: picked, rate_per_minute: Number(rate) || 120, ...(expiry !== "never" ? { expires_in_days: Number(expiry) } : {}) },
    }),
    onSuccess: onCreated,
    onError: (e) => { if (e instanceof ApiError) setErr(e); toast.error(errorText(e)); },
  });
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title="New API key"
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={create.isPending} disabled={!name.trim() || picked.length === 0} onClick={() => create.mutate()}>Create key</Button></>}>
      <div className="space-y-4">
        <Field label="Name" htmlFor="key-name" hint="The system that will use it, like Website form" error={err?.fieldError("name")}>
          <Input id="key-name" value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <fieldset>
          <legend className="text-[13px] font-medium">Scopes</legend>
          {err?.fieldError("scopes") && <p className="text-[12.5px] text-danger">{err.fieldError("scopes")}</p>}
          <div className="mt-1.5 space-y-1.5">
            {(scopes.data?.items ?? []).map((s) => (
              <label key={s.scope} className="flex items-start gap-2 text-[13px]">
                <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[hsl(var(--primary))]" checked={picked.includes(s.scope)}
                  onChange={(e) => setPicked(e.target.checked ? [...picked, s.scope] : picked.filter((x) => x !== s.scope))} />
                <span><span className="font-mono text-[12.5px]">{s.scope}</span> <span className="text-muted-fg">{s.description}</span></span>
              </label>
            ))}
          </div>
        </fieldset>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Requests per minute" htmlFor="key-rate" error={err?.fieldError("rate_per_minute")}>
            <Input id="key-rate" value={rate} inputMode="numeric" onChange={(e) => setRate(e.target.value.replace(/\D/g, ""))} />
          </Field>
          <Field label="Ends" htmlFor="key-expiry">
            <Select id="key-expiry" value={expiry} onValueChange={setExpiry}
              options={[{ value: "never", label: "Never" }, { value: "30", label: "In 30 days" }, { value: "90", label: "In 90 days" }, { value: "365", label: "In a year" }]} />
          </Field>
        </div>
      </div>
    </Dialog>
  );
}

// ---- webhooks -------------------------------------------------------------------------------------

function Webhooks({ tid }: { tid: string }) {
  const qc = useQueryClient();
  const b = `tenants/${tid}/integrations`;
  const subs = useQuery({ queryKey: ["webhooks", tid], queryFn: () => svc<{ items: WebhookSub[] }>("integrations", `${b}/webhooks`), refetchInterval: 30_000 });
  const [editing, setEditing] = useState<{ sub?: WebhookSub } | null>(null);
  const [secret, setSecret] = useState<WebhookSub | null>(null);
  const [deleting, setDeleting] = useState<WebhookSub | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["webhooks", tid] });
  const patch = useMutation({
    mutationFn: ({ s, body }: { s: WebhookSub; body: Record<string, unknown> }) => svc<WebhookSub>("integrations", `${b}/webhooks/${s.id}`, { method: "PATCH", body }),
    onSuccess: (s) => { refresh(); toast.success(s.enabled ? `${s.name} is on` : `${s.name} is paused`); },
    onError: (e) => toast.error(errorText(e)),
  });
  const rotate = useMutation({
    mutationFn: (s: WebhookSub) => svc<WebhookSub>("integrations", `${b}/webhooks/${s.id}/rotate_secret`, { method: "POST", body: {} }),
    onSuccess: (s) => { refresh(); setSecret(s); },
    onError: (e) => toast.error(errorText(e)),
  });
  const test = useMutation({
    mutationFn: (s: WebhookSub) => svc<{ ok: boolean; status: number; latency_ms: number; error?: string }>("integrations", `${b}/webhooks/${s.id}/test`, { method: "POST", body: {} }),
    onSuccess: (r, s) => {
      refresh();
      qc.invalidateQueries({ queryKey: ["webhook-deliveries", tid, s.id] });
      if (r.ok) toast.success(`Test delivered to ${s.name}: HTTP ${r.status} in ${r.latency_ms} ms`);
      else toast.error(`Test to ${s.name} failed: ${r.error ?? `HTTP ${r.status}`}`);
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const del = useMutation({
    mutationFn: (s: WebhookSub) => svc("integrations", `${b}/webhooks/${s.id}`, { method: "DELETE" }),
    onSuccess: () => { refresh(); setDeleting(null); toast.success("Webhook deleted"); },
    onError: (e) => toast.error(errorText(e)),
  });
  const items = subs.data?.items ?? [];
  return (
    <section aria-labelledby="webhooks-h" className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="max-w-3xl">
          <h2 id="webhooks-h" className="text-[15px] font-semibold">Webhooks</h2>
          <p className="text-[13px] text-muted-fg">ZenConnect posts events to your address, signed so you can check they came from here. Failed deliveries are retried for 24 hours.</p>
        </div>
        <Button onClick={() => setEditing({})}><Plus className="h-4 w-4" />New webhook</Button>
      </div>
      {subs.isLoading ? <Skeleton className="h-24" /> : subs.isError ? (
        <Card><EmptyState title="Webhooks are not available" description={errorText(subs.error)} /></Card>
      ) : items.length === 0 ? (
        <Card><EmptyState icon={<Webhook />} title="No webhooks yet" description="Add one to hear about callbacks, calls and AI actions as they happen." /></Card>
      ) : (
        <ul className="space-y-3" aria-label="Webhooks">
          {items.map((s) => {
            const st = s.stats_24h;
            const total = st.delivered + st.failed;
            return (
              <li key={s.id}>
                <Card className="p-4" data-testid={`webhook-${s.name}`}>
                  <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <h3 className="flex flex-wrap items-center gap-2 text-[14px] font-semibold">{s.name}{s.enabled ? <Pill tone="success">On</Pill> : <Badge>Paused</Badge>}</h3>
                      <p className="truncate font-mono text-[12px] text-muted-fg" title={s.url}>{s.url}</p>
                    </div>
                    <Button size="sm" variant="secondary" loading={test.isPending && test.variables?.id === s.id} onClick={() => test.mutate(s)}><Send className="h-3.5 w-3.5" />Send test</Button>
                    <Menu>
                      <MenuTrigger asChild>
                        <Button variant="ghost" size="iconSm" aria-label={`More for ${s.name}`}><MoreHorizontal className="h-4 w-4" /></Button>
                      </MenuTrigger>
                      <MenuContent>
                        <MenuItem onSelect={() => setEditing({ sub: s })}>Edit</MenuItem>
                        <MenuItem onSelect={() => patch.mutate({ s, body: { enabled: !s.enabled } })}>{s.enabled ? "Pause" : "Switch on"}</MenuItem>
                        <MenuItem icon={<RotateCw />} onSelect={() => rotate.mutate(s)}>New signing secret</MenuItem>
                        <MenuSeparator />
                        <MenuItem icon={<Trash2 />} danger onSelect={() => setDeleting(s)}>Delete</MenuItem>
                      </MenuContent>
                    </Menu>
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1">{s.events.map((e) => <Badge key={e}>{e}</Badge>)}</div>
                  <dl className="mt-3 grid grid-cols-2 gap-2 text-[13px] sm:grid-cols-4" aria-label={`Deliveries to ${s.name}, last 24 hours`}>
                    <div><dt className="text-[12px] text-muted-fg">Delivered, 24 h</dt><dd className="font-semibold tabular">{st.delivered}{total > 0 && <span className="font-normal text-muted-fg"> of {total}</span>}</dd></div>
                    <div><dt className="text-[12px] text-muted-fg">Failed, 24 h</dt><dd className={st.failed ? "font-semibold text-danger tabular" : "font-semibold tabular"}>{st.failed}{st.pending > 0 && <span className="font-normal text-muted-fg"> · {st.pending} retrying</span>}</dd></div>
                    <div><dt className="text-[12px] text-muted-fg">Answer time</dt><dd className="font-semibold tabular">{total ? `${st.avg_latency_ms} ms` : "None yet"}{total > 0 && <span className="font-normal text-muted-fg"> · p95 {st.p95_latency_ms} ms</span>}</dd></div>
                    <div><dt className="text-[12px] text-muted-fg">Last delivery</dt><dd className="font-semibold">{st.last_delivered_at ? relative(st.last_delivered_at) : "None yet"}{st.last_response_status ? <span className="font-normal text-muted-fg"> · HTTP {st.last_response_status}</span> : null}</dd></div>
                  </dl>
                  <Button size="sm" variant="ghost" className="mt-2" aria-expanded={open === s.id} onClick={() => setOpen(open === s.id ? null : s.id)}>
                    {open === s.id ? "Hide deliveries" : "Show deliveries"}
                  </Button>
                  {open === s.id && <Deliveries tid={tid} sub={s} />}
                </Card>
              </li>
            );
          })}
        </ul>
      )}
      {editing && <WebhookEditor tid={tid} sub={editing.sub} onClose={() => setEditing(null)} onSaved={(s) => { setEditing(null); refresh(); if (s.secret) setSecret(s); }} />}
      <Dialog open={!!secret} onOpenChange={(v) => !v && setSecret(null)} title="Copy the signing secret now" description="This is the only time it is shown. Your receiver uses it to check each delivery's webhook-signature."
        footer={<Button onClick={() => setSecret(null)}>I stored it</Button>}>
        {secret?.secret && <CopyField label={`Signing secret for ${secret.name}`} value={secret.secret} />}
      </Dialog>
      <ConfirmDelete open={!!deleting} title={`Delete ${deleting?.name ?? ""}?`} description="Deliveries stop, and its delivery history is removed."
        busy={del.isPending} onCancel={() => setDeleting(null)} onConfirm={() => deleting && del.mutate(deleting)} />
    </section>
  );
}

function WebhookEditor({ tid, sub, onClose, onSaved }: { tid: string; sub?: WebhookSub; onClose: () => void; onSaved: (s: WebhookSub) => void }) {
  const types = useQuery({ queryKey: ["webhook-event-types"], queryFn: () => svc<{ items: EventType[] }>("integrations", "integrations/webhook_event_types"), staleTime: 10 * 60_000 });
  const [name, setName] = useState(sub?.name ?? "");
  const [url, setUrl] = useState(sub?.url ?? "https://");
  const [events, setEvents] = useState<string[]>(sub?.events ?? ["callback.requested"]);
  const [err, setErr] = useState<ApiError | null>(null);
  const save = useMutation({
    mutationFn: () => sub
      ? svc<WebhookSub>("integrations", `tenants/${tid}/integrations/webhooks/${sub.id}`, { method: "PATCH", body: { name: name.trim(), url: url.trim(), events } })
      : svc<WebhookSub>("integrations", `tenants/${tid}/integrations/webhooks`, { method: "POST", body: { name: name.trim(), url: url.trim(), events } }),
    onSuccess: (s) => { toast.success(`${s.name} saved`); onSaved(s); },
    onError: (e) => { if (e instanceof ApiError) setErr(e); toast.error(errorText(e)); },
  });
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title={sub ? `Edit ${sub.name}` : "New webhook"} wide
      description="Internal addresses only work when they are on the allowed list under Actions."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={save.isPending} disabled={!name.trim() || events.length === 0} onClick={() => save.mutate()}>Save</Button></>}>
      <div className="space-y-4">
        <Field label="Name" htmlFor="wh-name" error={err?.fieldError("name")}><Input id="wh-name" value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="Address" htmlFor="wh-url" error={err?.fieldError("url")}><Input id="wh-url" value={url} onChange={(e) => setUrl(e.target.value)} className="font-mono" spellCheck={false} /></Field>
        <fieldset>
          <legend className="text-[13px] font-medium">Events</legend>
          {err?.fieldError("events") && <p className="text-[12.5px] text-danger">{err.fieldError("events")}</p>}
          <div className="mt-1.5 grid gap-1.5 sm:grid-cols-2">
            {(types.data?.items ?? []).filter((t) => t.type !== "webhook.test").map((t) => (
              <label key={t.type} className="flex items-start gap-2 text-[13px]">
                <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[hsl(var(--primary))]" checked={events.includes(t.type)}
                  onChange={(e) => setEvents(e.target.checked ? [...events, t.type] : events.filter((x) => x !== t.type))} />
                <span><span className="font-mono text-[12.5px]">{t.type}</span><span className="block text-[12px] text-muted-fg">{t.description}</span></span>
              </label>
            ))}
          </div>
        </fieldset>
      </div>
    </Dialog>
  );
}

function Deliveries({ tid, sub }: { tid: string; sub: WebhookSub }) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["webhook-deliveries", tid, sub.id],
    queryFn: () => svc<{ items: Delivery[] }>("integrations", `tenants/${tid}/integrations/webhooks/${sub.id}/deliveries?limit=20`),
    refetchInterval: 15_000,
  });
  const again = useMutation({
    mutationFn: (d: Delivery) => svc<Delivery>("integrations", `tenants/${tid}/integrations/webhook_deliveries/${d.id}/redeliver`, { method: "POST", body: {} }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["webhook-deliveries", tid, sub.id] }); toast.success("Queued to send again"); },
    onError: (e) => toast.error(errorText(e)),
  });
  if (q.isLoading) return <Skeleton className="mt-2 h-16" />;
  const items = q.data?.items ?? [];
  if (!items.length) return <p className="mt-2 text-[13px] text-muted-fg">No deliveries yet.</p>;
  return (
    <div className="mt-2 rounded-xl border border-border">
      <Table aria-label={`Recent deliveries to ${sub.name}`}>
        <thead><tr><Th>Event</Th><Th>Status</Th><Th>Answer</Th><Th>Tries</Th><Th>When</Th><Th className="relative"><span className="sr-only">Actions</span></Th></tr></thead>
        <tbody>
          {items.map((d) => (
            <tr key={d.id}>
              <Td className="font-mono text-[12.5px]">{d.event_type}</Td>
              <Td><Pill tone={DELIVERY[d.status].tone}>{DELIVERY[d.status].label}</Pill>{d.last_error && <div className="max-w-[14rem] truncate text-[12px] text-muted-fg" title={d.last_error}>{d.last_error}</div>}</Td>
              <Td className="whitespace-nowrap tabular text-[12.5px]">{d.response_status ? `HTTP ${d.response_status}` : ""}{d.latency_ms != null ? ` · ${d.latency_ms} ms` : ""}</Td>
              <Td className="tabular">{d.attempts}</Td>
              <Td className="whitespace-nowrap text-[12.5px]">{relative(d.delivered_at ?? d.created_at)}</Td>
              <Td className="text-right">{(d.status === "failed" || d.status === "delivered") && <Button size="sm" variant="ghost" onClick={() => again.mutate(d)} aria-label={`Send again: ${d.event_type}`}>Send again</Button>}</Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </div>
  );
}
